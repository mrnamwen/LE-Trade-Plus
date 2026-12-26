// Player-posted Wanted Buy Orders (Services tab): players escrow Chaos/Divines to post either
//  - Item Buy Order: category/base/unique + ilvl/corrupted/links + 0-4 stat min filters + max bid
//  - Bulk Buy Order: any Faustus-exchange stackable + quantity + price each
// Evaluates incoming live market offers (onOfferAdded) AND periodic simulated seller fills scaled by bid / market value.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { compileSearch, matchesOffer, type SearchBody } from '../api/trade.ts'
import { exchangeChaos, exchangeData } from './faustus.ts'
import { currencyTable } from './data.ts'
import { league } from './league.ts'
import { ServiceError } from './services.ts'
import { Rng } from './rng.ts'
import type { EventBus } from './event-bus.ts'
import type { Market } from './market.ts'
import type { Item, Offer } from './types.ts'

export type WantedOrderKind = 'item' | 'bulk'
export type WantedOrderStatus = 'open' | 'ready' | 'expired' | 'cancelled' | 'claimed'

export interface WantedItemSpec {
  query: SearchBody
  summary: string
  estFairChaos: number
}

export interface WantedBulkSpec {
  type: string // Metadata/...
  what: string
  eachChaos: number
  marketEachChaos: number
}

export interface WantedOrderRow {
  id: string
  owner: string
  account: string
  league: string
  kind: WantedOrderKind
  status: WantedOrderStatus
  spec: WantedItemSpec | WantedBulkSpec
  budgetChaos: number
  spentChaos: number
  qtyWanted: number
  qtyFilled: number
  qtyClaimed: number
  result: Item | null
  createdAt: number
  expiresAt: number
  note: string | null
}

export interface WantedQuote {
  kind: WantedOrderKind
  marketChaos: number
  bidChaos: number
  ratio: number
  pace: 'instant' | 'fast' | 'normal' | 'slow' | 'rare'
  summary: string
}

const HOUR = 3_600_000
const MAX_OPEN_ORDERS = 15

function paceOf(ratio: number): WantedQuote['pace'] {
  if (ratio >= 1.1) return 'instant'
  if (ratio >= 0.98) return 'fast'
  if (ratio >= 0.85) return 'normal'
  if (ratio >= 0.65) return 'slow'
  return 'rare'
}

export function quoteWantedItem(query: SearchBody, bidChaos: number, market: Market): WantedQuote {
  if (!(bidChaos >= 1)) throw new ServiceError('Bid must be at least 1 Chaos Orb', 400)
  const compiled = compileSearch(market, { ...query, query: { ...query.query, status: { option: 'any' } } })
  const matches: number[] = []
  for (const o of market.offers.values()) {
    if (matchesOffer(o, compiled)) {
      matches.push(o.priceChaos)
      if (matches.length >= 40) break
    }
  }
  matches.sort((a, b) => a - b)
  const marketChaos = matches.length
    ? Math.max(1, Math.round(matches[Math.min(matches.length - 1, Math.floor(matches.length * 0.25))]))
    : Math.max(1, Math.round(bidChaos))
  const ratio = Math.round((bidChaos / marketChaos) * 100) / 100
  const parts: string[] = []
  const q = query.query ?? {}
  if (typeof q.name === 'string' && q.name) parts.push(q.name)
  if (typeof q.type === 'string' && q.type) parts.push(q.type)
  if (q.term) parts.push(q.term)
  const cat = q.filters?.type_filters?.filters?.category?.option
  if (!parts.length && cat) parts.push(cat)
  const statCount = (q.stats ?? []).reduce((s, g) => s + (g.filters?.filter(f => !f.disabled).length ?? 0), 0)
  if (statCount > 0) parts.push(`${statCount} mod filter${statCount === 1 ? '' : 's'}`)
  return {
    kind: 'item',
    marketChaos,
    bidChaos: Math.round(bidChaos),
    ratio,
    pace: paceOf(ratio),
    summary: parts.join(' · ') || 'Any item',
  }
}

const currencyMetaById = new Map(currencyTable.currencies.map(c => [c.id.toLowerCase(), c.metadata]))

export function resolveBulkType(typeOrId: string): string {
  const t = typeOrId.trim()
  if (exchangeData?.items[t]) return t
  const mapped = currencyMetaById.get(t.toLowerCase())
  if (mapped && exchangeData?.items[mapped]) return mapped
  // Also match exact item name (case-insensitive) as convenience.
  const low = t.toLowerCase()
  for (const [k, v] of Object.entries(exchangeData?.items ?? {})) {
    if (v.name.toLowerCase() === low) return k
  }
  return t
}

export function quoteWantedBulk(type: string, qty: number, eachChaos: number, market: Market): WantedQuote {
  const resolved = resolveBulkType(type)
  const ex = exchangeData?.items[resolved]
  if (!ex) throw new ServiceError('Unknown bulk item type', 400)
  if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) throw new ServiceError('Quantity must be between 1 and 10,000', 400)
  if (!(eachChaos > 0)) throw new ServiceError('Price each must be positive', 400)
  const marketEach = exchangeChaos(type, market.leagueDayAt(Date.now()), league().seed) ?? eachChaos
  const marketChaos = Math.max(1, Math.round(marketEach * qty))
  const bidChaos = Math.max(1, Math.round(eachChaos * qty))
  const ratio = Math.round((eachChaos / Math.max(0.001, marketEach)) * 100) / 100
  return {
    kind: 'bulk',
    marketChaos,
    bidChaos,
    ratio,
    pace: paceOf(ratio),
    summary: `${qty} x ${ex.name}`,
  }
}

export class WantedOrders {
  constructor(private db: DatabaseSync, private market: Market, private bus: EventBus | null = null) {
    db.exec(`CREATE TABLE IF NOT EXISTS wanted_orders (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL, league TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL, spec_json TEXT NOT NULL,
      budget_chaos REAL NOT NULL, spent_chaos REAL NOT NULL DEFAULT 0,
      qty_wanted INTEGER NOT NULL DEFAULT 1, qty_filled INTEGER NOT NULL DEFAULT 0,
      qty_claimed INTEGER NOT NULL DEFAULT 0, result_json TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, note TEXT
    )`)
  }

  private toRow(r: Record<string, unknown>): WantedOrderRow {
    return {
      id: String(r.id),
      owner: String(r.owner),
      account: String(r.account),
      league: String(r.league),
      kind: String(r.kind) as WantedOrderKind,
      status: String(r.status) as WantedOrderStatus,
      spec: JSON.parse(String(r.spec_json)) as WantedItemSpec | WantedBulkSpec,
      budgetChaos: Number(r.budget_chaos),
      spentChaos: Number(r.spent_chaos),
      qtyWanted: Number(r.qty_wanted),
      qtyFilled: Number(r.qty_filled),
      qtyClaimed: Number(r.qty_claimed),
      result: r.result_json ? JSON.parse(String(r.result_json)) as Item : null,
      createdAt: Number(r.created_at),
      expiresAt: Number(r.expires_at),
      note: r.note == null ? null : String(r.note),
    }
  }

  list(owner: string): WantedOrderRow[] {
    const rows = this.db.prepare('SELECT * FROM wanted_orders WHERE owner = ? ORDER BY created_at DESC LIMIT 50').all(owner) as Record<string, unknown>[]
    return rows.map(r => this.toRow(r))
  }

  get(id: string, owner: string): WantedOrderRow | null {
    const r = this.db.prepare('SELECT * FROM wanted_orders WHERE id = ? AND owner = ?').get(id, owner) as Record<string, unknown> | undefined
    return r ? this.toRow(r) : null
  }

  private openCount(owner: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) as n FROM wanted_orders WHERE owner = ? AND status = 'open'").get(owner) as { n: number }).n)
  }

  createItem(owner: string, account: string, leagueName: string, query: SearchBody, bidChaos: number, hours: number, now = Date.now()): WantedOrderRow {
    if (this.openCount(owner) >= MAX_OPEN_ORDERS) throw new ServiceError(`At most ${MAX_OPEN_ORDERS} open wanted requests at a time`, 409)
    const q = quoteWantedItem(query, bidChaos, this.market)
    const dur = Math.min(24, Math.max(1, Math.round(hours || 6)))
    const spec: WantedItemSpec = { query: { ...query, query: { ...query.query, status: { option: 'any' } } }, summary: q.summary, estFairChaos: q.marketChaos }
    const row: WantedOrderRow = {
      id: `wo-${randomUUID().slice(0, 12)}`, owner, account, league: leagueName,
      kind: 'item', status: 'open', spec, budgetChaos: q.bidChaos, spentChaos: 0,
      qtyWanted: 1, qtyFilled: 0, qtyClaimed: 0, result: null, createdAt: now, expiresAt: now + dur * HOUR, note: null,
    }
    this.save(row)
    return row
  }

  createBulk(owner: string, account: string, leagueName: string, type: string, qty: number, eachChaos: number, hours: number, now = Date.now()): WantedOrderRow {
    if (this.openCount(owner) >= MAX_OPEN_ORDERS) throw new ServiceError(`At most ${MAX_OPEN_ORDERS} open wanted requests at a time`, 409)
    const resolved = resolveBulkType(type)
    const q = quoteWantedBulk(resolved, qty, eachChaos, this.market)
    const ex = exchangeData!.items[resolved]!
    const marketEach = exchangeChaos(resolved, this.market.leagueDayAt(now), league().seed) ?? eachChaos
    const dur = Math.min(24, Math.max(1, Math.round(hours || 6)))
    const spec: WantedBulkSpec = { type: resolved, what: ex.name, eachChaos: Math.round(eachChaos * 100) / 100, marketEachChaos: Math.round(marketEach * 100) / 100 }
    const row: WantedOrderRow = {
      id: `wb-${randomUUID().slice(0, 12)}`, owner, account, league: leagueName,
      kind: 'bulk', status: 'open', spec, budgetChaos: q.bidChaos, spentChaos: 0,
      qtyWanted: qty, qtyFilled: 0, qtyClaimed: 0, result: null, createdAt: now, expiresAt: now + dur * HOUR, note: null,
    }
    this.save(row)
    return row
  }

  save(row: WantedOrderRow): void {
    this.db.prepare(`INSERT OR REPLACE INTO wanted_orders (
      id, owner, account, league, kind, status, spec_json, budget_chaos, spent_chaos,
      qty_wanted, qty_filled, qty_claimed, result_json, created_at, expires_at, note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.owner, row.account, row.league, row.kind, row.status, JSON.stringify(row.spec),
      row.budgetChaos, row.spentChaos, row.qtyWanted, row.qtyFilled, row.qtyClaimed,
      row.result ? JSON.stringify(row.result) : null, row.createdAt, row.expiresAt, row.note,
    )
  }

  /** Evaluates a newly listed live offer against open item buy orders (instant snipe if price <= bid). */
  onOffer(offer: Offer, now = Date.now()): WantedOrderRow[] {
    if (offer.game) return [] // don't auto-buy another player's Merchant Tab item silently
    const open = this.db.prepare("SELECT * FROM wanted_orders WHERE kind = 'item' AND status = 'open'").all() as Record<string, unknown>[]
    const filled: WantedOrderRow[] = []
    for (const raw of open) {
      const row = this.toRow(raw)
      if (row.expiresAt <= now) continue
      if (offer.seller && offer.seller.toLowerCase() === row.account.toLowerCase()) continue
      if (offer.priceChaos > row.budgetChaos) continue
      const spec = row.spec as WantedItemSpec
      const compiled = compileSearch(this.market, spec.query)
      if (!matchesOffer(offer, compiled, now)) continue
      const savings = Math.max(0, Math.round(row.budgetChaos - offer.priceChaos))
      const next: WantedOrderRow = {
        ...row,
        status: 'ready',
        spentChaos: Math.round(offer.priceChaos),
        qtyFilled: 1,
        result: offer.item,
        note: savings > 0 ? `Matched for ${Math.round(offer.priceChaos)}c (saves ${savings}c on claim).` : `Matched for ${Math.round(offer.priceChaos)}c.`,
      }
      this.save(next)
      this.market.offers.delete(offer.id)
      filled.push(next)
      this.bus?.emit('wanted_order', {
        orderId: next.id, kind: 'item', status: 'ready',
        summary: spec.summary,
        message: `Buy order filled: ${offer.item.name || offer.item.baseType} (${Math.round(offer.priceChaos)}c).`,
      }, next.account)
      break
    }
    return filled
  }

  /** Periodic tick: fills open item/bulk buy orders scaled by bid / market ratio, and expires overdue ones. */
  tick(now = Date.now(), elapsedMs = 5000, rollFn: () => number = Math.random): WantedOrderRow[] {
    const open = this.db.prepare("SELECT * FROM wanted_orders WHERE status = 'open'").all() as Record<string, unknown>[]
    const changed: WantedOrderRow[] = []
    const rng = new Rng(now >>> 0)
    for (const raw of open) {
      const row = this.toRow(raw)
      if (now >= row.expiresAt) {
        const next: WantedOrderRow = { ...row, status: 'expired', note: 'Request expired; claim any filled items and unspent Chaos refund.' }
        this.save(next)
        changed.push(next)
        this.bus?.emit('wanted_order', {
          orderId: next.id, kind: row.kind, status: 'expired',
          summary: row.kind === 'bulk' ? (row.spec as WantedBulkSpec).what : (row.spec as WantedItemSpec).summary,
          message: `Wanted request expired (${row.qtyFilled}/${row.qtyWanted} filled).`,
        }, next.account)
        continue
      }
      if (row.kind === 'item') {
        const spec = row.spec as WantedItemSpec
        const ratio = row.budgetChaos / Math.max(1, spec.estFairChaos)
        // Average minutes to fill based on bid relative to market.
        const avgMinutes = ratio >= 1.1 ? 3 : ratio >= 0.98 ? 8 : ratio >= 0.85 ? 25 : ratio >= 0.65 ? 90 : 360
        const p = 1 - Math.exp(-elapsedMs / (avgMinutes * 60_000))
        if (rollFn() < p) {
          const compiled = compileSearch(this.market, spec.query)
          const match = [...this.market.offers.values()].find(o => !o.game && !o.seller && o.priceChaos <= row.budgetChaos && matchesOffer(o, compiled, now))
            ?? [...this.market.offers.values()].find(o => !o.game && !o.seller && matchesOffer(o, compiled, now))
          if (match) {
            const paid = Math.min(row.budgetChaos, Math.round(match.priceChaos))
            const savings = Math.max(0, Math.round(row.budgetChaos - paid))
            const next: WantedOrderRow = {
              ...row,
              status: 'ready',
              spentChaos: paid,
              qtyFilled: 1,
              result: match.item,
              note: savings > 0 ? `Filled for ${paid}c (saves ${savings}c on claim).` : `Filled for ${paid}c.`,
            }
            this.save(next)
            this.market.offers.delete(match.id)
            changed.push(next)
            this.bus?.emit('wanted_order', {
              orderId: next.id, kind: 'item', status: 'ready',
              summary: spec.summary,
              message: `Buy order filled: ${match.item.name || match.item.baseType} (${paid}c).`,
            }, next.account)
          }
        }
      } else {
        const spec = row.spec as WantedBulkSpec
        const marketEach = exchangeChaos(spec.type, this.market.leagueDayAt(now), league().seed) ?? spec.marketEachChaos
        const ratio = spec.eachChaos / Math.max(0.001, marketEach)
        const avgMinutes = ratio >= 1.05 ? 2 : ratio >= 0.95 ? 5 : ratio >= 0.85 ? 12 : ratio >= 0.7 ? 35 : 180
        const p = 1 - Math.exp(-elapsedMs / (avgMinutes * 60_000))
        if (rollFn() < p) {
          const rem = row.qtyWanted - row.qtyFilled
          const chunk = Math.min(rem, Math.max(1, Math.ceil(rem * (0.2 + rng.next() * 0.35))))
          const filledNow = row.qtyFilled + chunk
          const spentNow = Math.round(Math.min(row.budgetChaos, filledNow * spec.eachChaos))
          const done = filledNow >= row.qtyWanted
          const next: WantedOrderRow = {
            ...row,
            status: done ? 'ready' : 'open',
            qtyFilled: filledNow,
            spentChaos: spentNow,
            note: done ? `All ${row.qtyWanted} x ${spec.what} ready to claim!` : `Filled ${filledNow}/${row.qtyWanted} x ${spec.what}.`,
          }
          this.save(next)
          changed.push(next)
          if (done) {
            this.bus?.emit('wanted_order', {
              orderId: next.id, kind: 'bulk', status: 'ready',
              summary: `${row.qtyWanted} x ${spec.what}`,
              message: `Bulk buy order filled: ${row.qtyWanted} x ${spec.what} ready to claim!`,
            }, next.account)
          }
        }
      }
    }
    return changed
  }

  cancel(id: string, owner: string): { row: WantedOrderRow; refundChaos: number } {
    const row = this.get(id, owner)
    if (!row) throw new ServiceError('wanted order not found', 404)
    if (row.status !== 'open') throw new ServiceError('only open requests can be cancelled', 409)
    const refundChaos = Math.max(0, Math.round(row.budgetChaos - row.spentChaos))
    const next: WantedOrderRow = { ...row, status: 'cancelled', note: refundChaos > 0 ? `Cancelled; ${refundChaos}c refunded to Earnings.` : 'Cancelled.' }
    this.save(next)
    return { row: next, refundChaos }
  }
}
