// The Services tab's API (domain/services.ts), carried out in game by the le-trade-bridge mod:
//  GET  /api/le/profiles/:p/services                  boards, what the player took, what they can hand in
//  POST /api/le/profiles/:p/services/bots             {botId}   rent an aura bot for 30 minutes
//  POST /api/le/profiles/:p/services/wanted/:id       {itemId}  hand in an item, paid at once
//  POST /api/le/profiles/:p/services/bulk/:id                   hand in the stash's amount (up to what is wanted)
//  POST /api/le/profiles/:p/services/crafts/:id/accept          take a crafting job (the clock starts)
//  POST /api/le/profiles/:p/services/crafts/:id       {itemId}  hand in the crafted item before the time runs out
//  POST /api/le/profiles/:p/services/bosses/:id/accept          take a boss job (the mod watches the fight)
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { BridgeClient } from '../domain/localexile.ts'
import { AURA_BOTS, BOT_MINUTES, bossExtraReward, botBridgePayload, checkBotRental, MAX_BOSS_JOBS, MAX_BOTS, minBulkHandIn, rewardOf, ServiceError, type AuraBot, type BossJob, type GameOwner, type JobRow, type Services } from '../domain/services.ts'
import { craftOptionsForItem, findCraftableEntry, listCraftableBases, quoteCraftOrder, type CraftOrders, type CraftTargetSpec } from '../domain/craft-orders.ts'
import { quoteWantedBulk, quoteWantedItem, type WantedBulkSpec, type WantedItemSpec, type WantedOrders } from '../domain/wanted-orders.ts'
import { fromGameItem } from '../domain/game-item.ts'
import { toGiveSpec } from '../domain/item-spec.ts'
import { exchangeChaos, exchangeData } from '../domain/faustus.ts'
import { league } from '../domain/league.ts'
import type { SearchBody } from './trade.ts'
import type { Market } from '../domain/market.ts'
import type { WealthTracker } from '../domain/wealth.ts'
import { isProfileName } from '../domain/profile-name.ts'

export function registerServicesApi(
  app: FastifyInstance,
  services: Services,
  wealth: WealthTracker,
  mod: BridgeClient | null,
  craftOrders?: CraftOrders,
  wantedOrders?: WantedOrders,
  market?: Market,
): void {
  /** The player's account and league in game (their stash snapshot), or a 409 saying why there is none. */
  const ownerOf = (p: string, reply: FastifyReply): (GameOwner & { key: string }) | null => {
    if (!isProfileName(p)) { void reply.code(400).send({ error: 'invalid profile name' }); return null }
    if (!mod) { void reply.code(409).send({ error: 'Services run in game: LE.trade is not connected to LocalExile' }); return null }
    const s = wealth.snapshotOf(p)
    if (!s) { void reply.code(409).send({ error: 'Log in with a character in game first: Services hand items in and pay there' }); return null }
    return { account: s.account, league: s.league, snapshot: s, key: `${s.account}@${s.league}` }
  }
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof ServiceError) return reply.code(e.status).send({ error: e.message })
    throw e
  }
  const reward = (chaos: number) => rewardOf(chaos, services.divineChaos)

  /** Tells the mod every accepted boss job of an owner (it watches the fights and pays the kills). */
  const syncBoss = async (o: { account: string; league: string; key: string }) => {
    const jobs = services.rows(o.key, 'boss').filter(r => r.status === 'accepted').map(r => {
      const j = r.job as BossJob
      return { id: r.id, boss: j.boss, arm: j.arm, varieties: j.kill, areas: j.areas ?? [], uber: !!j.uber, killAll: !!j.killAll, reward: reward(j.rewardChaos) }
    })
    const r = await mod!.request('bossjobs', { account: o.account, league: o.league, jobs })
    if (!r.ok) app.log.warn(`boss jobs of ${o.key}: ${r.message}`)
  }
  // The mod forgets jobs on a restart and must hear of expired ones: every minute, each owner with boss jobs.
  if (mod) setInterval(() => {
    const owners = new Set<string>()
    for (const s of wealth.allSnapshots()) {
      const key = `${s.account}@${s.league}`
      if (owners.has(key)) continue
      owners.add(key)
      const late = services.expire(key)
      if (late.some(r => r.kind === 'boss') || services.rows(key, 'boss').some(r => r.status === 'accepted'))
        void syncBoss({ account: s.account, league: s.league, key })
    }
  }, 60_000).unref()

  app.get<{ Params: { profile: string } }>('/api/le/profiles/:profile/services', { logLevel: 'warn' }, async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    const now = Date.now()
    services.expire(o.key, now)
    const b = services.board(now)
    const rows = services.rows(o.key)
    const status = (id: string) => rows.find(r => r.id === id)
    const div = services.divineChaos
    const bots = rows.filter(r => r.kind === 'bot' && (r.due ?? 0) > now)
    const openBossRows = rows.filter(r => r.kind === 'boss' && r.status === 'accepted')
    const activeBoss = openBossRows.length ? (openBossRows[0].job as BossJob).boss : null
    return {
      character: o.snapshot.character, divineChaos: div, windowEndsAt: b.wanted[0]?.expiresAt ?? b.bosses[0]?.expiresAt ?? null,
      maxBots: MAX_BOTS, botMinutes: BOT_MINUTES, maxBossJobs: MAX_BOSS_JOBS,
      bots: AURA_BOTS.map(bot => ({ ...bot, priceChaos: Math.max(1, Math.round(bot.priceDiv * div)) })),
      myBots: bots.map(r => ({ botId: (r.job as { id: string }).id, name: (r.job as { name: string }).name, until: r.due })),
      wanted: b.wanted.filter(w => status(w.id)?.status !== 'done').map(w => ({ ...w, candidates: services.candidates(o.snapshot, w) })),
      bulk: b.bulk.map(k => ({ ...k, amount: k.amount - (status(k.id)?.filled ?? 0), have: services.stashCount(o.snapshot, k.type) })).filter(k => k.amount > 0),
      crafts: b.crafts.map(c => {
        const r = status(c.id)
        return { ...c, status: r?.status ?? null, due: r?.due ?? null, candidates: r?.status === 'accepted' ? services.candidates(o.snapshot, c) : [] }
      }).filter(c => c.status !== 'done'),
      bosses: b.bosses.map(k => {
        const r = status(k.id)
        const rewardChaos = r?.status === 'accepted'
          ? (r.job as BossJob).rewardChaos
          : activeBoss === k.boss
            ? bossExtraReward(k.rewardChaos, k.keyChaos)
            : k.rewardChaos
        return { ...k, rewardChaos, status: r?.status ?? null, due: r?.due ?? null, note: r?.note ?? null }
      }).filter(k => k.status !== 'done'),
      craftableBases: listCraftableBases(o.snapshot),
      craftOrders: craftOrders ? craftOrders.list(o.key) : [],
      myWantedOrders: wantedOrders ? wantedOrders.list(o.key) : [],
      history: rows.filter(r => r.status !== 'accepted' && r.kind !== 'bot').slice(0, 12).map(r => ({ id: r.id, kind: r.kind, status: r.status, at: r.at, note: r.note, job: r.job })),
    }
  })

  // ---- List of Faustus-tradeable bulk stackables (for Wanted Buy Order picker) ----
  app.get('/api/le/services/bulk-items', { logLevel: 'warn' }, async () => {
    const day = market ? market.leagueDayAt(Date.now()) : 1
    const seed = league().seed
    const items = Object.entries(exchangeData?.items ?? {})
      .map(([type, v]) => {
        const each = exchangeChaos(type, day, seed)
        return each != null && each > 0 ? { type, name: v.name, cat: v.cat, eachChaos: +each.toFixed(2) } : null
      })
      .filter((x): x is { type: string; name: string; cat: string; eachChaos: number } => !!x)
      .sort((a, b) => a.name.localeCompare(b.name))
    return { items }
  })

  // ---- Order a Craft ----
  app.get<{ Params: { profile: string }; Querystring: { itemId?: string } }>('/api/le/profiles/:profile/services/craft-options', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    try {
      const entry = findCraftableEntry(o.snapshot, Number(req.query.itemId))
      if (!entry) throw new ServiceError('that item is not a craftable base in your stash or inventory', 404)
      return craftOptionsForItem(entry.item)
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string }; Body: { itemId?: number; targets?: CraftTargetSpec[]; insured?: boolean } }>(
    '/api/le/profiles/:profile/services/craft-orders/quote', async (req, reply) => {
      const o = ownerOf(req.params.profile, reply); if (!o) return
      if (!market) return reply.code(500).send({ error: 'market unavailable' })
      try {
        const entry = findCraftableEntry(o.snapshot, Number(req.body?.itemId))
        if (!entry) throw new ServiceError('that item is not a craftable base in your stash or inventory', 404)
        return quoteCraftOrder(entry.item, req.body?.targets ?? [], !!req.body?.insured, market)
      } catch (e) { return fail(reply, e) }
    },
  )

  app.post<{ Params: { profile: string }; Body: { itemId?: number; targets?: CraftTargetSpec[]; insured?: boolean } }>(
    '/api/le/profiles/:profile/services/craft-orders', async (req, reply) => {
      const o = ownerOf(req.params.profile, reply); if (!o) return
      if (!craftOrders || !market) return reply.code(500).send({ error: 'craft orders unavailable' })
      try {
        const itemId = Number(req.body?.itemId)
        const entry = findCraftableEntry(o.snapshot, itemId)
        if (!entry) throw new ServiceError('that item is not a craftable base in your stash or inventory', 404)
        const quote = quoteCraftOrder(entry.item, req.body?.targets ?? [], !!req.body?.insured, market)
        const r = await mod!.request<{ item: Record<string, unknown>; paidText: string }>('escrow_craft', {
          account: o.account, league: o.league, itemId,
          priceChaos: quote.totalChaos, divineChaos: Math.round(services.divineChaos),
          what: `Craft order (${entry.item.baseType})`,
        })
        if (!r.ok) throw new ServiceError(r.message)
        const escrowed = r.data?.item ? fromGameItem(r.data.item as never, `escrow:${itemId}`) : entry.item
        const order = craftOrders.create(o.key, o.account, o.league, escrowed, quote)
        return { ok: true, order, message: `Order placed with ${order.crafter} (${r.data?.paidText ?? `${quote.totalChaos}c`}). ETA ~${quote.estimatedMinutes} min.` }
      } catch (e) { return fail(reply, e) }
    },
  )

  app.post<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/services/craft-orders/:id/cancel', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    if (!craftOrders) return reply.code(500).send({ error: 'craft orders unavailable' })
    try {
      const existing = craftOrders.get(req.params.id, o.key)
      if (!existing) throw new ServiceError('craft order not found', 404)
      if (existing.status !== 'waiting') throw new ServiceError('can only cancel an order while waiting for a crafter')
      const r = await mod!.request('refund', {
        account: o.account, league: o.league,
        reward: reward(existing.totalChaos),
        text: `Craft order cancelled: ${existing.base.baseType}`,
      })
      if (!r.ok) throw new ServiceError(r.message)
      const order = craftOrders.cancel(existing.id, o.key)
      return { ok: true, order, message: `Cancelled. ${existing.totalChaos}c refunded to Faustus's Earnings — claim your base back.` }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/services/craft-orders/:id/claim', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    if (!craftOrders) return reply.code(500).send({ error: 'craft orders unavailable' })
    try {
      const row = craftOrders.get(req.params.id, o.key)
      if (!row) throw new ServiceError('craft order not found', 404)
      if (!['ready', 'missed', 'cancelled_ready'].includes(row.status) || !row.result) {
        throw new ServiceError('this order is not ready to claim yet')
      }
      const spec = toGiveSpec(row.result)
      const label = row.status === 'ready' ? `Craft order ready: ${row.result.name || row.result.baseType}`
        : row.status === 'missed' ? `Craft order missed (base returned): ${row.base.baseType}`
        : `Cancelled craft base returned: ${row.base.baseType}`
      const r = await mod!.request<{ where?: string }>('deliver', { account: o.account, league: o.league, spec, text: label })
      if (!r.ok) throw new ServiceError(r.message)
      const claimed = craftOrders.markClaimed(row.id, o.key, r.data?.where ?? 'stash')
      return { ok: true, order: claimed, message: r.message }
    } catch (e) { return fail(reply, e) }
  })

  // ---- Post a Wanted Request (Buy Orders) ----
  app.post<{ Params: { profile: string }; Body: { kind?: 'item' | 'bulk'; query?: SearchBody; bidChaos?: number; type?: string; qty?: number; eachChaos?: number } }>(
    '/api/le/profiles/:profile/services/wanted-orders/quote', async (req, reply) => {
      const o = ownerOf(req.params.profile, reply); if (!o) return
      if (!market) return reply.code(500).send({ error: 'market unavailable' })
      try {
        if (req.body?.kind === 'bulk') {
          return quoteWantedBulk(req.body.type ?? '', Number(req.body.qty), Number(req.body.eachChaos), market)
        }
        return quoteWantedItem(req.body?.query ?? {}, Number(req.body?.bidChaos), market)
      } catch (e) { return fail(reply, e) }
    },
  )

  app.post<{ Params: { profile: string }; Body: { kind?: 'item' | 'bulk'; query?: SearchBody; bidChaos?: number; type?: string; qty?: number; eachChaos?: number; hours?: number } }>(
    '/api/le/profiles/:profile/services/wanted-orders', async (req, reply) => {
      const o = ownerOf(req.params.profile, reply); if (!o) return
      if (!wantedOrders || !market) return reply.code(500).send({ error: 'wanted orders unavailable' })
      try {
        const kind = req.body?.kind === 'bulk' ? 'bulk' : 'item'
        const quote = kind === 'bulk'
          ? quoteWantedBulk(req.body?.type ?? '', Number(req.body?.qty), Number(req.body?.eachChaos), market)
          : quoteWantedItem(req.body?.query ?? {}, Number(req.body?.bidChaos), market)
        const r = await mod!.request<{ paidText?: string }>('pay', {
          account: o.account, league: o.league,
          priceChaos: quote.bidChaos, divineChaos: Math.round(services.divineChaos),
          what: `Wanted request (${quote.summary})`,
        })
        if (!r.ok) throw new ServiceError(r.message)
        const order = kind === 'bulk'
          ? wantedOrders.createBulk(o.key, o.account, o.league, req.body!.type!, Number(req.body!.qty), Number(req.body!.eachChaos), Number(req.body?.hours ?? 6))
          : wantedOrders.createItem(o.key, o.account, o.league, req.body?.query ?? {}, quote.bidChaos, Number(req.body?.hours ?? 6))
        return { ok: true, order, message: `Posted wanted request for ${quote.summary} (escrowed ${r.data?.paidText ?? `${quote.bidChaos}c`}).` }
      } catch (e) { return fail(reply, e) }
    },
  )

  app.post<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/services/wanted-orders/:id/claim', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    if (!wantedOrders) return reply.code(500).send({ error: 'wanted orders unavailable' })
    try {
      const row = wantedOrders.get(req.params.id, o.key)
      if (!row) throw new ServiceError('wanted order not found', 404)
      let deliveredMsg = ''
      let nextClaimed = row.qtyClaimed
      if (row.kind === 'item') {
        if (row.status !== 'ready' || !row.result) throw new ServiceError('no item ready to claim yet')
        const r = await mod!.request<{ where?: string }>('deliver', {
          account: o.account, league: o.league, spec: toGiveSpec(row.result),
          text: `Wanted order filled: ${row.result.name || row.result.baseType}`,
        })
        if (!r.ok) throw new ServiceError(r.message)
        nextClaimed = 1
        deliveredMsg = r.message
      } else {
        const unclaimed = row.qtyFilled - row.qtyClaimed
        const spec = row.spec as WantedBulkSpec
        if (unclaimed > 0) {
          const r = await mod!.request<{ delivered?: number }>('deliver', {
            account: o.account, league: o.league,
            stack: { type: spec.type, amount: unclaimed },
            text: `Wanted bulk filled: ${spec.what}`,
          })
          if (!r.ok) throw new ServiceError(r.message)
          const put = r.data?.delivered ?? unclaimed
          nextClaimed += put
          deliveredMsg = r.message
        }
      }
      const isTerminal = row.status === 'ready' || row.status === 'expired' || row.status === 'cancelled'
      const allClaimed = nextClaimed >= row.qtyFilled
      let refundMsg = ''
      if (isTerminal && allClaimed) {
        const refundChaos = row.status === 'cancelled' ? 0 : Math.max(0, Math.round(row.budgetChaos - row.spentChaos))
        if (refundChaos > 0) {
          const rr = await mod!.request('refund', {
            account: o.account, league: o.league,
            reward: reward(refundChaos),
            text: `Wanted order surplus refund`,
          })
          if (rr.ok) refundMsg = ` Refunded ${refundChaos}c to Faustus's Earnings.`
        }
      }
      const nextStatus = isTerminal && allClaimed ? 'claimed' : row.status
      const next = { ...row, qtyClaimed: nextClaimed, status: nextStatus, note: (deliveredMsg + refundMsg).trim() || row.note }
      wantedOrders.save(next)
      if (!deliveredMsg && !refundMsg) throw new ServiceError('nothing ready to claim yet')
      return { ok: true, order: next, message: (deliveredMsg + refundMsg).trim() }
    } catch (e) { return fail(reply, e) }
  })

  app.delete<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/services/wanted-orders/:id', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    if (!wantedOrders) return reply.code(500).send({ error: 'wanted orders unavailable' })
    try {
      const existing = wantedOrders.get(req.params.id, o.key)
      if (!existing) throw new ServiceError('wanted order not found', 404)
      if (existing.status !== 'open') throw new ServiceError('only open requests can be cancelled')
      const { row, refundChaos } = wantedOrders.cancel(existing.id, o.key)
      if (refundChaos > 0) {
        await mod!.request('refund', {
          account: o.account, league: o.league,
          reward: reward(refundChaos),
          text: `Wanted request cancelled (${row.kind === 'bulk' ? (row.spec as WantedBulkSpec).what : (row.spec as WantedItemSpec).summary})`,
        })
      }
      return { ok: true, order: row, message: refundChaos > 0 ? `Cancelled. ${refundChaos}c refunded to Faustus's Earnings.` : 'Cancelled.' }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string }; Body: { botId?: string } }>('/api/le/profiles/:profile/services/bots', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    const bot = AURA_BOTS.find(b => b.id === req.body?.botId)
    if (!bot) return reply.code(404).send({ error: 'no such bot' })
    const now = Date.now()
    const activeBots = services.rows(o.key, 'bot')
      .filter(r => (r.due ?? 0) > now)
      .map(r => AURA_BOTS.find(x => x.id === (r.job as { id?: string }).id) ?? (r.job as AuraBot))
    try { checkBotRental(activeBots, bot) } catch (e) { return fail(reply, e) }
    const priceChaos = Math.max(1, Math.round(bot.priceDiv * services.divineChaos))
    const botPayload = botBridgePayload(bot.id)
    if (!botPayload) return reply.code(500).send({ error: 'bot build data unavailable' })
    const r = await mod!.request<{ until: string }>('aurabot', {
      account: o.account, league: o.league, minutes: BOT_MINUTES, priceChaos, divineChaos: Math.round(services.divineChaos),
      bot: botPayload,
    })
    if (!r.ok) return reply.code(409).send({ error: r.message })
    services.save({ id: `${bot.id}@${now}`, owner: o.key, kind: 'bot', status: 'done', at: now, due: Date.parse(r.data?.until ?? '') || now + BOT_MINUTES * 60_000, job: bot, note: r.message, filled: 0 })
    return { ok: true, message: r.message }
  })

  app.post<{ Params: { profile: string; id: string }; Body: { itemId?: number } }>('/api/le/profiles/:profile/services/wanted/:id', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    try {
      const w = services.find('wanted', req.params.id)
      if (services.row(w.id, o.key)?.status === 'done') throw new ServiceError('already sold to this buyer')
      const itemId = Number(req.body?.itemId)
      if (!services.candidates(o.snapshot, w).some(c => c.itemId === itemId)) throw new ServiceError('that item does not fill this request (or is no longer where it was)')
      const r = await mod!.request('handin', { account: o.account, league: o.league, itemId, reward: reward(w.payChaos), text: `Wanted: ${w.buyer} bought your ${w.slot.toLowerCase()}` })
      if (!r.ok) throw new ServiceError(r.message)
      services.save({ id: w.id, owner: o.key, kind: 'wanted', status: 'done', at: Date.now(), due: null, job: w, note: `paid ${w.payChaos} chaos`, filled: 1 })
      return { ok: true, message: `${w.buyer} paid ${w.payChaos} Chaos worth into Faustus's Earnings.` }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/services/bulk/:id', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    try {
      const k = services.find('bulk', req.params.id)
      const before = services.row(k.id, o.key)
      const filledBefore = before?.filled ?? 0
      const remaining = k.amount - filledBefore
      const n = Math.min(remaining, services.stashCount(o.snapshot, k.type))
      if (n <= 0) throw new ServiceError('none to hand in: your stash holds none, or the buyer has all they wanted')
      const minBatch = minBulkHandIn(k.amount, filledBefore)
      if (n < minBatch) throw new ServiceError(`hand in at least ${minBatch} x ${k.what} (25% of the request, or the remaining ${remaining})`)
      const pay = Math.round(n * k.eachChaos)
      if (pay < 1) throw new ServiceError('too few to be worth a Chaos Orb')
      const r = await mod!.request('handin', { account: o.account, league: o.league, type: k.type, amount: n, reward: reward(pay), text: `Wanted: ${k.buyer} bought ${n} x ${k.what}` })
      if (!r.ok) throw new ServiceError(r.message)
      const filled = (before?.filled ?? 0) + n
      services.save({ id: k.id, owner: o.key, kind: 'bulk', status: filled >= k.amount ? 'done' : 'accepted', at: Date.now(), due: null, job: k, note: `${filled} handed in`, filled })
      return { ok: true, message: `${k.buyer} paid ${pay} Chaos worth for ${n} x ${k.what}.` }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/services/crafts/:id/accept', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    try {
      const row = services.accept(o.key, 'craft', req.params.id)
      return { ok: true, due: row.due }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string; id: string }; Body: { itemId?: number } }>('/api/le/profiles/:profile/services/crafts/:id', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    try {
      services.expire(o.key)
      const row = services.row(req.params.id, o.key)
      if (row?.status !== 'accepted') throw new ServiceError(row?.status === 'failed' ? 'the time ran out: no reward' : 'accept the job first')
      const c = row.job as ReturnType<Services['board']>['crafts'][number]
      const itemId = Number(req.body?.itemId)
      if (!services.candidates(o.snapshot, c).some(x => x.itemId === itemId)) throw new ServiceError('that item does not reach the target (or is no longer where it was)')
      const r = await mod!.request('handin', { account: o.account, league: o.league, itemId, reward: reward(c.rewardChaos), text: `Crafting job: ${c.client} took the ${c.base}` })
      if (!r.ok) throw new ServiceError(r.message)
      services.save({ ...row, status: 'done', at: Date.now(), note: `paid ${c.rewardChaos} chaos`, filled: 1 })
      return { ok: true, message: `${c.client} paid ${c.rewardChaos} Chaos worth into Faustus's Earnings.` }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/services/bosses/:id/accept', async (req, reply) => {
    const o = ownerOf(req.params.profile, reply); if (!o) return
    try {
      const row = services.accept(o.key, 'boss', req.params.id)
      await syncBoss(o)
      return { ok: true, due: row.due }
    } catch (e) { return fail(reply, e) }
  })
}

/** The mod's "bossjob" events: a kill paid the job (done) or the fight failed (failed: accept it again). */
export function onBossJobEvent(services: Services, e: Record<string, unknown>, owners: () => { account: string; league: string }[]): JobRow | null {
  if (typeof e.id !== 'string' || typeof e.account !== 'string') return null
  for (const o of owners().filter(x => x.account.toLowerCase() === (e.account as string).toLowerCase())) {
    const row = services.row(e.id, `${o.account}@${o.league}`)
    if (row?.status !== 'accepted') continue
    const next = { ...row, status: e.outcome === 'done' ? 'done' as const : 'failed' as const, at: Date.now(), note: typeof e.reason === 'string' ? e.reason : null }
    services.save(next)
    return next
  }
  return null
}
