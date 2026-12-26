// The Wealth page's API (domain/wealth.ts): a Profile's net worth now, its history and its session.
//  GET    /api/le/wealth/:profile                 the report (tabs, rows, unpriced, categories, session)
//  GET    /api/le/wealth/:profile/history?hours=  the recorded worth (0 or none: the whole league)
//  POST   /api/le/wealth/:profile/session         starts a session now (ertrag per hour is counted from here)
//  DELETE /api/le/wealth/:profile/session         ends it
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { WealthTracker } from '../domain/wealth.ts'
import type { BridgeClient } from '../domain/localexile.ts'
import type { Market } from '../domain/market.ts'
import type { RateSource } from '../domain/rates.ts'
import { LIQUIDATION_TIERS, LIQUIDATION_TIER_LIST, previewLiquidation, type Liquidations, type LiquidationTierId } from '../domain/liquidation.ts'
import { itemJson } from './item-json.ts'
import { LEAGUE } from './trade.ts'
import { prefetchIcons } from './web.ts'
import { isProfileName } from '../domain/profile-name.ts'

export function registerWealthApi(
  app: FastifyInstance,
  wealth: WealthTracker,
  liquidations?: Liquidations,
  market?: Market,
  rates?: RateSource,
  mod?: BridgeClient | null,
): void {
  const profileOf = (p: string, reply: FastifyReply) => {
    const name = (p ?? '').trim()
    if (!isProfileName(name)) { void reply.code(400).send({ error: 'invalid profile' }); return null }
    return name
  }

  app.get<{ Params: { profile: string } }>('/api/le/wealth/:profile', { logLevel: 'warn' }, async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const now = Date.now()
    const r = wealth.report(p, now)
    wealth.record(r, now)
    const rows = r.rows.map(({ item, ...row }) => {
      const api = item ? itemJson(item, LEAGUE) : undefined
      return { ...row, ...(api ? { item: api, icon: api.icon } : {}) }
    })
    prefetchIcons(rows.map(x => x.icon), m => app.log.info(m))
    return { ...r, rows, session: wealth.session(r.owner) }
  })

  app.get<{ Params: { profile: string }; Querystring: { hours?: string } }>('/api/le/wealth/:profile/history', { logLevel: 'warn' }, async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const hours = Number(req.query.hours ?? 0)
    const r = wealth.report(p)
    return { owner: r.owner, points: wealth.history(r.owner, hours > 0 ? Date.now() - hours * 3_600_000 : 0) }
  })

  app.post<{ Params: { profile: string } }>('/api/le/wealth/:profile/session', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    return wealth.startSession(wealth.report(p))
  })

  app.delete<{ Params: { profile: string } }>('/api/le/wealth/:profile/session', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    wealth.stopSession(wealth.report(p).owner)
    return { ok: true }
  })

  // ---- Bulk Stash Liquidation ("TFT-style Bulk Sell") ----
  app.get<{ Params: { profile: string } }>('/api/le/wealth/:profile/liquidations', { logLevel: 'warn' }, async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const s = wealth.snapshotOf(p)
    const owner = s ? `${s.account}@${s.league}` : `profile:${p}`
    return {
      tiers: LIQUIDATION_TIER_LIST,
      liquidations: liquidations ? liquidations.list(owner) : [],
    }
  })

  app.post<{ Params: { profile: string }; Body: { tabIds?: number[]; categories?: string[]; excludeTypes?: string[]; includeTypes?: string[]; minStackChaos?: number; tier?: LiquidationTierId; includeRawCurrency?: boolean } }>(
    '/api/le/wealth/:profile/liquidate/preview', async (req, reply) => {
      const p = profileOf(req.params.profile, reply); if (!p) return
      if (!market || !rates) return reply.code(500).send({ error: 'market unavailable' })
      const s = wealth.snapshotOf(p)
      if (!s) return reply.code(409).send({ error: 'Log in with a character in game first: bulk liquidation runs on your personal stash.' })
      const body = req.body ?? {}
      const tabIds = Array.isArray(body.tabIds) ? body.tabIds.map(Number).filter(Number.isFinite) : s.tabs.filter(t => !t.hidden).map(t => t.tab)
      const tier: LiquidationTierId = body.tier && body.tier in LIQUIDATION_TIERS ? body.tier : 'instant'
      return previewLiquidation(s, market, rates.chaosPer('divine'), {
        tabIds,
        categories: body.categories,
        excludeTypes: body.excludeTypes,
        includeTypes: body.includeTypes,
        minStackChaos: body.minStackChaos,
        tier,
        includeRawCurrency: !!body.includeRawCurrency,
      })
    },
  )

  app.post<{ Params: { profile: string }; Body: { tabIds?: number[]; categories?: string[]; excludeTypes?: string[]; includeTypes?: string[]; minStackChaos?: number; tier?: LiquidationTierId; includeRawCurrency?: boolean } }>(
    '/api/le/wealth/:profile/liquidate', async (req, reply) => {
      const p = profileOf(req.params.profile, reply); if (!p) return
      if (!liquidations || !market || !rates || !mod) return reply.code(409).send({ error: 'Bulk liquidation requires an active game connection.' })
      const s = wealth.snapshotOf(p)
      if (!s) return reply.code(409).send({ error: 'Log in with a character in game first.' })
      const body = req.body ?? {}
      const tabIds = Array.isArray(body.tabIds) ? body.tabIds.map(Number).filter(Number.isFinite) : []
      if (!tabIds.length) return reply.code(400).send({ error: 'Select at least one personal stash tab to liquidate.' })
      const tier: LiquidationTierId = body.tier && body.tier in LIQUIDATION_TIERS ? body.tier : 'instant'
      const preview = previewLiquidation(s, market, rates.chaosPer('divine'), {
        tabIds,
        categories: body.categories,
        excludeTypes: body.excludeTypes,
        includeTypes: body.includeTypes,
        minStackChaos: body.minStackChaos,
        tier,
        includeRawCurrency: !!body.includeRawCurrency,
      })
      if (!preview.lines.length || preview.netChaos < 1) {
        return reply.code(400).send({ error: 'Nothing eligible to liquidate in the selected tabs (total below 1 Chaos).' })
      }
      const immediate = tier === 'instant'
      const text = `Bulk liquidation (${preview.tier.label}, ${Math.round(preview.tier.rate * 100)}%)`
      const r = await mod.request('liquidate', {
        account: s.account,
        league: s.league,
        tabs: preview.tabIds,
        items: preview.lines.map(l => ({ type: l.type, amount: l.qty, name: l.name })),
        ...(immediate ? { reward: preview.payout } : {}),
        text,
      })
      if (!r.ok) return reply.code(409).send({ error: r.message })
      const row = liquidations.record(`${s.account}@${s.league}`, s.account, s.league, preview)
      const message = immediate
        ? `Liquidated ${preview.lines.length} item type(s) for ${preview.payoutText} (in Faustus's Earnings).`
        : `Consigned ${preview.lines.length} item type(s) (${preview.tier.label} ${Math.round(preview.tier.rate * 100)}%) — ${preview.payoutText} arrives in ${preview.tier.minMinutes}-${preview.tier.maxMinutes} min.`
      return { ok: true, liquidation: row, message }
    },
  )
}
