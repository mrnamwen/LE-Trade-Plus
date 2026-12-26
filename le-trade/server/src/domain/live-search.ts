// Live Search ("Whoop") engine: watches newly arriving market offers (Market.onOfferAdded)
// using the exact same compileSearch/matchesOffer matcher as /api/trade/search.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { compileSearch, hideoutToken, matchesOffer, sellerOf, type CompiledSearch, type SearchBody } from '../api/trade.ts'
import type { EventBus, LiveMatchEvent } from './event-bus.ts'
import type { Market } from './market.ts'
import type { Offer } from './types.ts'

export interface LiveSearchRow {
  id: string
  profile: string
  name: string
  query: SearchBody
  enabled: boolean
  sound: boolean
  inGameToast: boolean
  matchCount: number
  lastMatchAt: number | null
  createdAt: number
}

interface CompiledWatcher {
  row: LiveSearchRow
  compiled: CompiledSearch
}

const MAX_WATCHERS_PER_PROFILE = 20
const MAX_DEDUP = 2000
const MAX_RECENT_PER_PROFILE = 50

export class LiveSearchEngine {
  private watchers = new Map<string, CompiledWatcher>()
  private seen = new Set<string>()
  private recent = new Map<string, LiveMatchEvent[]>()

  constructor(private db: DatabaseSync, private market: Market, private bus: EventBus) {
    db.exec(`CREATE TABLE IF NOT EXISTS live_searches (
      id TEXT PRIMARY KEY, profile TEXT NOT NULL, name TEXT NOT NULL,
      query_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      sound INTEGER NOT NULL DEFAULT 1, in_game_toast INTEGER NOT NULL DEFAULT 1,
      match_count INTEGER NOT NULL DEFAULT 0, last_match_at INTEGER,
      created_at INTEGER NOT NULL
    )`)
    this.reload()
  }

  private toRow(r: Record<string, unknown>): LiveSearchRow {
    return {
      id: String(r.id),
      profile: String(r.profile),
      name: String(r.name),
      query: JSON.parse(String(r.query_json)) as SearchBody,
      enabled: Number(r.enabled) === 1,
      sound: Number(r.sound) === 1,
      inGameToast: Number(r.in_game_toast) === 1,
      matchCount: Number(r.match_count),
      lastMatchAt: r.last_match_at == null ? null : Number(r.last_match_at),
      createdAt: Number(r.created_at),
    }
  }

  reload(): void {
    this.watchers.clear()
    const rows = this.db.prepare('SELECT * FROM live_searches').all() as Record<string, unknown>[]
    for (const raw of rows) {
      const row = this.toRow(raw)
      if (row.enabled) this.watchers.set(row.id, { row, compiled: compileSearch(this.market, row.query) })
    }
  }

  list(profile: string): LiveSearchRow[] {
    const rows = this.db.prepare('SELECT * FROM live_searches WHERE LOWER(profile) = LOWER(?) ORDER BY created_at DESC').all(profile) as Record<string, unknown>[]
    return rows.map(r => this.toRow(r))
  }

  recentMatches(profile: string): LiveMatchEvent[] {
    return [...(this.recent.get(profile.toLowerCase()) ?? [])]
  }

  create(profile: string, name: string, query: SearchBody, opts: { sound?: boolean; inGameToast?: boolean } = {}, now = Date.now()): LiveSearchRow {
    const existing = this.list(profile)
    if (existing.length >= MAX_WATCHERS_PER_PROFILE) {
      throw new Error(`At most ${MAX_WATCHERS_PER_PROFILE} live searches per profile`)
    }
    const row: LiveSearchRow = {
      id: `ls-${randomUUID().slice(0, 10)}`,
      profile,
      name: name.trim().slice(0, 80) || 'Live Search',
      query,
      enabled: true,
      sound: opts.sound ?? true,
      inGameToast: opts.inGameToast ?? true,
      matchCount: 0,
      lastMatchAt: null,
      createdAt: now,
    }
    this.save(row)
    this.watchers.set(row.id, { row, compiled: compileSearch(this.market, row.query) })
    return row
  }

  update(profile: string, id: string, patch: Partial<Pick<LiveSearchRow, 'name' | 'enabled' | 'sound' | 'inGameToast'>>): LiveSearchRow | null {
    const raw = this.db.prepare('SELECT * FROM live_searches WHERE id = ? AND LOWER(profile) = LOWER(?)').get(id, profile) as Record<string, unknown> | undefined
    if (!raw) return null
    const row = this.toRow(raw)
    const next: LiveSearchRow = {
      ...row,
      ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 80) || row.name } : {}),
      ...(patch.enabled !== undefined ? { enabled: !!patch.enabled } : {}),
      ...(patch.sound !== undefined ? { sound: !!patch.sound } : {}),
      ...(patch.inGameToast !== undefined ? { inGameToast: !!patch.inGameToast } : {}),
    }
    this.save(next)
    if (next.enabled) this.watchers.set(next.id, { row: next, compiled: compileSearch(this.market, next.query) })
    else this.watchers.delete(next.id)
    return next
  }

  remove(profile: string, id: string): boolean {
    const res = this.db.prepare('DELETE FROM live_searches WHERE id = ? AND LOWER(profile) = LOWER(?)').run(id, profile)
    this.watchers.delete(id)
    return Number(res.changes) > 0
  }

  private save(row: LiveSearchRow): void {
    this.db.prepare(`INSERT OR REPLACE INTO live_searches (
      id, profile, name, query_json, enabled, sound, in_game_toast, match_count, last_match_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.profile, row.name, JSON.stringify(row.query),
      row.enabled ? 1 : 0, row.sound ? 1 : 0, row.inGameToast ? 1 : 0,
      row.matchCount, row.lastMatchAt, row.createdAt,
    )
  }

  /** Evaluates a newly added live offer against all enabled live search watchers. */
  onOffer(offer: Offer, now = Date.now()): LiveMatchEvent[] {
    if (!this.watchers.size) return []
    const matched: LiveMatchEvent[] = []
    for (const w of this.watchers.values()) {
      // Never alert on player's own listing.
      if (offer.seller && offer.seller.toLowerCase() === w.row.profile.toLowerCase()) continue
      const dedupKey = `${w.row.id}:${offer.id}`
      if (this.seen.has(dedupKey)) continue
      if (!matchesOffer(offer, w.compiled, now)) continue
      this.seen.add(dedupKey)
      if (this.seen.size > MAX_DEDUP) {
        const oldest = this.seen.values().next().value
        if (oldest) this.seen.delete(oldest)
      }
      w.row.matchCount++
      w.row.lastMatchAt = now
      this.db.prepare('UPDATE live_searches SET match_count = ?, last_match_at = ? WHERE id = ?')
        .run(w.row.matchCount, now, w.row.id)
      const s = sellerOf(offer)
      const event: LiveMatchEvent = {
        searchId: w.row.id,
        searchName: w.row.name,
        offerId: offer.id,
        itemName: offer.item.name || offer.item.baseType,
        baseType: offer.item.baseType,
        price: offer.price,
        priceChaos: offer.priceChaos,
        seller: s.account,
        hideoutToken: hideoutToken(offer.id, now),
        indexedAt: offer.indexedAt,
        sound: w.row.sound,
        inGameToast: w.row.inGameToast,
      }
      const key = w.row.profile.toLowerCase()
      const list = this.recent.get(key) ?? []
      list.unshift(event)
      if (list.length > MAX_RECENT_PER_PROFILE) list.length = MAX_RECENT_PER_PROFILE
      this.recent.set(key, list)
      this.bus.emit('live_match', event, w.row.profile)
      matched.push(event)
    }
    return matched
  }
}
