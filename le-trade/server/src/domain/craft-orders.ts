// Order a Craft (Services tab): players escrow a craftable base item from their personal stash/inventory plus
// Cost-to-Recreate materials + 15% crafter fee (and optional +25% Insurance for 0% miss chance).
// A simulated crafter picks up the order, works for 5-30 min, and produces either the finished item
// (preserving base, ilvl, quality, sockets, influences, synthesis, implicits, and fractured mods) or a miss
// returning the original base.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { baseByName, catalogMods, computeStats, renderMod } from './catalog.ts'
import { fromGameItem, GameItemError, type GameItem } from './game-item.ts'
import { poolOf, rollMod } from './generator.ts'
import { Rng } from './rng.ts'
import { difficultyOf, ServiceError } from './services.ts'
import { estimateCostToRecreate } from './valuation-c2r.ts'
import type { EventBus } from './event-bus.ts'
import type { Market } from './market.ts'
import type { Item, ItemMod } from './types.ts'
import type { StashSnapshot } from './wealth.ts'

export type CraftOrderStatus = 'waiting' | 'crafting' | 'ready' | 'missed' | 'cancelled_ready' | 'claimed'

export interface CraftTargetSpec {
  modId: string
}

export interface CraftTargetOption {
  modId: string
  family: string
  label: string
  name: string
  kind: 'prefix' | 'suffix'
  tier: number
  tierCount?: number
  level: number
  weight: number
}

export interface CraftableBaseSummary {
  itemId: number
  name: string
  baseType: string
  slot: string
  ilvl: number
  rarity: string
  where: string
  fracturedCount: number
  influences: string[]
  synthesised: boolean
}

export interface CraftOrderQuote {
  baseType: string
  ilvl: number
  targets: CraftTargetOption[]
  insured: boolean
  materialsChaos: number
  feeChaos: number
  insuranceChaos: number
  totalChaos: number
  missChance: number
  estimatedMinutes: number
  craftPath?: string
}

export interface CraftOrderRow {
  id: string
  owner: string
  account: string
  league: string
  status: CraftOrderStatus
  base: Item
  targets: CraftTargetOption[]
  insured: boolean
  materialsChaos: number
  feeChaos: number
  totalChaos: number
  missChance: number
  crafter: string
  createdAt: number
  startAt: number
  dueAt: number
  result: Item | null
  note: string | null
}

const CRAFTERS = ['Craftmaster Ilse', 'Spicysushi_sim', 'Belton_offline', 'HarvestHanna', 'EssenceErik', 'MetamodMax', 'EldritchEva', 'FractureFelix']
const FEE_RATE = 0.15
const INSURANCE_RATE = 0.25
const MIN_MATERIALS_CHAOS = 10
const MIN_FEE_CHAOS = 10

export function findCraftableEntry(snapshot: StashSnapshot, itemId: number): { item: Item; where: string; raw: GameItem } | null {
  const scan = (entries: StashSnapshot['inventory'], where: string) => {
    for (const e of entries) {
      if (e.itemId !== itemId) continue
      if (e.item.corrupted || e.item.mirrored) return null
      if (e.item.rarity !== 'normal' && e.item.rarity !== 'magic' && e.item.rarity !== 'rare') return null
      try {
        const item = fromGameItem(e.item, `craft-base:${e.itemId}`)
        if (item.misc || item.slot === 'map' || item.corrupted || item.mirrored) return null
        const base = baseByName.get(item.baseType)
        if (!base?.pool) return null
        return { item, where, raw: e.item }
      } catch (err) {
        if (err instanceof GameItemError) return null
        throw err
      }
    }
    return null
  }
  for (const t of snapshot.tabs) {
    const hit = scan(t.items, `stash tab "${t.name}"`)
    if (hit) return hit
  }
  return scan(snapshot.inventory, 'inventory')
}

export function listCraftableBases(snapshot: StashSnapshot): CraftableBaseSummary[] {
  const out: CraftableBaseSummary[] = []
  const scan = (entries: StashSnapshot['inventory'], where: string) => {
    for (const e of entries) {
      if (e.item.corrupted || e.item.mirrored) continue
      if (e.item.rarity !== 'normal' && e.item.rarity !== 'magic' && e.item.rarity !== 'rare') continue
      let item: Item
      try { item = fromGameItem(e.item, `craft-base:${e.itemId}`) } catch { continue }
      if (item.misc || item.slot === 'map' || item.corrupted || item.mirrored) continue
      if (!baseByName.get(item.baseType)?.pool) continue
      out.push({
        itemId: e.itemId,
        name: item.name && item.name !== item.baseType ? `${item.name}, ${item.baseType}` : item.baseType,
        baseType: item.baseType,
        slot: item.slot,
        ilvl: item.ilvl,
        rarity: item.rarity ?? 'normal',
        where,
        fracturedCount: (item.mods ?? []).filter(m => m.fractured).length,
        influences: Object.entries(item.influences ?? {}).filter(([, v]) => v).map(([k]) => k),
        synthesised: !!item.synthesised,
      })
    }
  }
  for (const t of snapshot.tabs) scan(t.items, `stash tab "${t.name}"`)
  scan(snapshot.inventory, 'inventory')
  return out.sort((a, b) => b.ilvl - a.ilvl || a.baseType.localeCompare(b.baseType)).slice(0, 120)
}

export function craftOptionsForItem(item: Item): {
  baseType: string
  ilvl: number
  maxPrefixes: number
  maxSuffixes: number
  lockedPrefixes: number
  lockedSuffixes: number
  fracturedMods: { id: string; kind: string; text: string }[]
  options: CraftTargetOption[]
} {
  const base = baseByName.get(item.baseType)
  if (!base?.pool) throw new ServiceError(`"${item.baseType}" cannot be craft-ordered`, 400)
  const fractured = (item.mods ?? []).filter(m => m.fractured)
  const lockedPrefixes = fractured.filter(m => m.kind === 'prefix').length
  const lockedSuffixes = fractured.filter(m => m.kind === 'suffix').length
  const lockedFamilies = new Set<number>()
  for (const m of fractured) {
    const def = catalogMods.get(m.id)
    if (def) def.families.forEach(f => lockedFamilies.add(f))
  }
  const pool = poolOf(base.pool, item.ilvl)
  const options: CraftTargetOption[] = []
  for (const e of pool) {
    if (e.def.families.some(f => lockedFamilies.has(f))) continue
    const kind = e.def.generation === 1 ? 'prefix' : 'suffix'
    const label = renderMod(e.def, e.def.stats.map(s => Math.round((s.min + s.max) / 2))).map(l => l.text).join(' / ')
    if (!label) continue
    options.push({
      modId: e.def.id,
      family: e.def.families[0] !== undefined ? String(e.def.families[0]) : e.def.id,
      label,
      name: e.def.name,
      kind,
      tier: e.tier ?? e.def.tier ?? 1,
      ...(e.tierCount ? { tierCount: e.tierCount } : {}),
      level: e.def.level,
      weight: e.weight,
    })
  }
  // Best tiers first within each prefix/suffix group.
  options.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label) || a.tier - b.tier)
  const maxAffix = item.slot === 'jewel' ? 2 : 3
  return {
    baseType: item.baseType,
    ilvl: item.ilvl,
    maxPrefixes: maxAffix,
    maxSuffixes: maxAffix,
    lockedPrefixes,
    lockedSuffixes,
    fracturedMods: fractured.map(m => ({ id: m.id, kind: m.kind, text: m.lines.map(l => l.text).join(' / ') })),
    options,
  }
}

export function validateAndResolveTargets(item: Item, specs: CraftTargetSpec[]): CraftTargetOption[] {
  if (!Array.isArray(specs) || specs.length < 1 || specs.length > 4) {
    throw new ServiceError('Pick between 1 and 4 target mods', 400)
  }
  const info = craftOptionsForItem(item)
  const byId = new Map(info.options.map(o => [o.modId, o]))
  let pre = info.lockedPrefixes, suf = info.lockedSuffixes
  const usedFamilies = new Set<string>()
  const resolved: CraftTargetOption[] = []
  for (const s of specs) {
    const opt = byId.get(s.modId)
    if (!opt) throw new ServiceError(`Mod "${s.modId}" is not valid for ${item.baseType} (ilvl ${item.ilvl})`, 400)
    if (usedFamilies.has(opt.family)) throw new ServiceError(`Duplicate mod family selected for "${opt.label}"`, 400)
    if (opt.kind === 'prefix') pre++
    else suf++
    if (pre > info.maxPrefixes) throw new ServiceError(`Too many prefixes (max ${info.maxPrefixes} including fractured mods)`, 400)
    if (suf > info.maxSuffixes) throw new ServiceError(`Too many suffixes (max ${info.maxSuffixes} including fractured mods)`, 400)
    usedFamilies.add(opt.family)
    resolved.push(opt)
  }
  return resolved
}

function buildTargetItem(baseItem: Item, targets: CraftTargetOption[], rng: Rng, fillRandom: boolean): Item {
  const base = baseByName.get(baseItem.baseType)
  const fractured = (baseItem.mods ?? []).filter(m => m.fractured).map(m => ({ ...m }))
  const mods: ItemMod[] = [...fractured]
  const usedFamilies = new Set<number>()
  for (const m of fractured) catalogMods.get(m.id)?.families.forEach(f => usedFamilies.add(f))
  const maxAffix = baseItem.slot === 'jewel' ? 2 : 3
  let pre = fractured.filter(m => m.kind === 'prefix').length
  let suf = fractured.filter(m => m.kind === 'suffix').length

  for (const t of targets) {
    const def = catalogMods.get(t.modId)
    if (!def) continue
    def.families.forEach(f => usedFamilies.add(f))
    if (t.kind === 'prefix') pre++
    else suf++
    mods.push(rollMod(rng, def, t.kind, { tier: t.tier, tierCount: t.tierCount }))
  }

  if (fillRandom && base?.pool) {
    const pool = poolOf(base.pool, baseItem.ilvl)
    const fillers = rng.int(1, 2)
    for (let i = 0; i < fillers && mods.length < maxAffix * 2; i++) {
      const open = pool.filter(e => {
        if (e.def.families.some(f => usedFamilies.has(f))) return false
        return e.def.generation === 1 ? pre < maxAffix : suf < maxAffix
      })
      if (!open.length) break
      const picked = rng.weighted(open, e => e.weight)
      if (!picked) break
      picked.def.families.forEach(f => usedFamilies.add(f))
      const kind = picked.def.generation === 1 ? 'prefix' : 'suffix'
      if (kind === 'prefix') pre++
      else suf++
      mods.push(rollMod(rng, picked.def, kind, picked))
    }
  }

  const out: Item = {
    ...baseItem,
    id: randomUUID(),
    rarity: 'rare',
    corrupted: false,
    mirrored: false,
    mods,
  }
  delete out.identified
  out.stats = computeStats(out)
  return out
}

export function quoteCraftOrder(item: Item, specs: CraftTargetSpec[], insured: boolean, market: Market): CraftOrderQuote {
  const targets = validateAndResolveTargets(item, specs)
  const rng = new Rng(0xcafebabe)
  const synth = buildTargetItem(item, targets, rng, false)
  const c2r = estimateCostToRecreate(synth, market.phase)
  const difficulty = difficultyOf(targets.map(t => ({ tier: t.tier, tierCount: t.tierCount })))
  const rawMat = Number.isFinite(c2r.rawCraftChaos) && c2r.rawCraftChaos > 0 ? c2r.rawCraftChaos : Number.isFinite(c2r.fairChaos) ? c2r.fairChaos : 50 * Math.pow(2, targets.length - 1)
  const materialsChaos = Math.max(MIN_MATERIALS_CHAOS, Math.round(rawMat))
  const feeChaos = Math.max(MIN_FEE_CHAOS, Math.round(materialsChaos * FEE_RATE))
  const rawMiss = targets.length >= 3 || difficulty >= 1.7
    ? Math.min(0.18, Math.max(0.05, Math.round((difficulty - 1.1) * 6) / 100))
    : 0
  const insuranceChaos = insured ? Math.round((materialsChaos + feeChaos) * INSURANCE_RATE) : 0
  const totalChaos = materialsChaos + feeChaos + insuranceChaos
  const missChance = insured ? 0 : rawMiss
  const estimatedMinutes = Math.min(30, Math.max(5, 5 + Math.round(difficulty * 7)))
  return {
    baseType: item.baseType,
    ilvl: item.ilvl,
    targets,
    insured,
    materialsChaos,
    feeChaos,
    insuranceChaos,
    totalChaos,
    missChance,
    estimatedMinutes,
    ...(c2r.bestPath ? { craftPath: c2r.bestPath } : {}),
  }
}

export function synthesizeCraftResult(baseItem: Item, targets: CraftTargetOption[], seed: number): Item {
  return buildTargetItem(baseItem, targets, new Rng(seed >>> 0), true)
}

export class CraftOrders {
  constructor(private db: DatabaseSync, private market: Market, private bus: EventBus | null = null) {
    db.exec(`CREATE TABLE IF NOT EXISTS craft_orders (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL, league TEXT NOT NULL,
      status TEXT NOT NULL, base_json TEXT NOT NULL, targets_json TEXT NOT NULL,
      insured INTEGER NOT NULL DEFAULT 0, materials_chaos REAL NOT NULL, fee_chaos REAL NOT NULL,
      total_chaos REAL NOT NULL, miss_chance REAL NOT NULL, crafter TEXT NOT NULL,
      created_at INTEGER NOT NULL, start_at INTEGER NOT NULL, due_at INTEGER NOT NULL,
      result_json TEXT, note TEXT
    )`)
  }

  private toRow(r: Record<string, unknown>): CraftOrderRow {
    return {
      id: String(r.id),
      owner: String(r.owner),
      account: String(r.account),
      league: String(r.league),
      status: String(r.status) as CraftOrderStatus,
      base: JSON.parse(String(r.base_json)) as Item,
      targets: JSON.parse(String(r.targets_json)) as CraftTargetOption[],
      insured: Number(r.insured) === 1,
      materialsChaos: Number(r.materials_chaos),
      feeChaos: Number(r.fee_chaos),
      totalChaos: Number(r.total_chaos),
      missChance: Number(r.miss_chance),
      crafter: String(r.crafter),
      createdAt: Number(r.created_at),
      startAt: Number(r.start_at),
      dueAt: Number(r.due_at),
      result: r.result_json ? JSON.parse(String(r.result_json)) as Item : null,
      note: r.note == null ? null : String(r.note),
    }
  }

  list(owner: string): CraftOrderRow[] {
    const rows = this.db.prepare('SELECT * FROM craft_orders WHERE owner = ? ORDER BY created_at DESC LIMIT 50').all(owner) as Record<string, unknown>[]
    return rows.map(r => this.toRow(r))
  }

  get(id: string, owner: string): CraftOrderRow | null {
    const r = this.db.prepare('SELECT * FROM craft_orders WHERE id = ? AND owner = ?').get(id, owner) as Record<string, unknown> | undefined
    return r ? this.toRow(r) : null
  }

  create(owner: string, account: string, league: string, base: Item, quote: CraftOrderQuote, now = Date.now()): CraftOrderRow {
    const rng = new Rng((now ^ this.market.leagueSeed) >>> 0)
    const id = `co-${randomUUID().slice(0, 12)}`
    const crafter = rng.pick(CRAFTERS)
    const waitMs = (1 + rng.next()) * 60_000
    const dueAt = now + quote.estimatedMinutes * 60_000
    const startAt = Math.min(now + waitMs, dueAt - 30_000)
    const row: CraftOrderRow = {
      id, owner, account, league, status: 'waiting', base, targets: quote.targets, insured: quote.insured,
      materialsChaos: quote.materialsChaos, feeChaos: quote.feeChaos, totalChaos: quote.totalChaos,
      missChance: quote.missChance, crafter, createdAt: now, startAt, dueAt, result: null, note: null,
    }
    this.save(row)
    return row
  }

  save(row: CraftOrderRow): void {
    this.db.prepare(`INSERT OR REPLACE INTO craft_orders (
      id, owner, account, league, status, base_json, targets_json, insured, materials_chaos,
      fee_chaos, total_chaos, miss_chance, crafter, created_at, start_at, due_at, result_json, note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.owner, row.account, row.league, row.status, JSON.stringify(row.base), JSON.stringify(row.targets),
      row.insured ? 1 : 0, row.materialsChaos, row.feeChaos, row.totalChaos, row.missChance, row.crafter,
      row.createdAt, row.startAt, row.dueAt, row.result ? JSON.stringify(row.result) : null, row.note,
    )
  }

  cancel(id: string, owner: string): CraftOrderRow {
    const row = this.get(id, owner)
    if (!row) throw new ServiceError('craft order not found', 404)
    if (row.status !== 'waiting') throw new ServiceError('can only cancel an order while waiting for a crafter', 409)
    const next: CraftOrderRow = { ...row, status: 'cancelled_ready', result: row.base, note: 'Cancelled before crafting started; currency refunded to Earnings.' }
    this.save(next)
    return next
  }

  markClaimed(id: string, owner: string, where: string): CraftOrderRow {
    const row = this.get(id, owner)
    if (!row) throw new ServiceError('craft order not found', 404)
    const next: CraftOrderRow = { ...row, status: 'claimed', note: `Delivered to ${where}` }
    this.save(next)
    return next
  }

  /** Advances waiting -> crafting -> ready/missed orders and notifies SSE listeners. */
  tick(now = Date.now(), rollFn: () => number = Math.random): CraftOrderRow[] {
    const active = this.db.prepare("SELECT * FROM craft_orders WHERE status IN ('waiting', 'crafting')").all() as Record<string, unknown>[]
    const changed: CraftOrderRow[] = []
    for (const raw of active) {
      const row = this.toRow(raw)
      if (row.status === 'waiting' && now >= row.startAt && now < row.dueAt) {
        const next: CraftOrderRow = { ...row, status: 'crafting' }
        this.save(next)
        changed.push(next)
        this.bus?.emit('craft_order', {
          orderId: next.id, status: next.status, base: next.base.baseType,
          message: `${next.crafter} started crafting your ${next.base.baseType}.`,
        }, next.account)
      } else if (now >= row.dueAt) {
        const missed = !row.insured && row.missChance > 0 && rollFn() < row.missChance
        const next: CraftOrderRow = missed
          ? { ...row, status: 'missed', result: row.base, note: `${row.crafter} missed the final step — claim your original base back.` }
          : {
              ...row,
              status: 'ready',
              result: synthesizeCraftResult(row.base, row.targets, (now ^ row.createdAt) >>> 0),
              note: `${row.crafter} finished your ${row.base.baseType}! Ready to claim.`,
            }
        this.save(next)
        changed.push(next)
        this.bus?.emit('craft_order', {
          orderId: next.id, status: next.status, base: next.base.baseType,
          ...(next.result ? { resultName: next.result.name || next.result.baseType } : {}),
          message: next.note ?? '',
        }, next.account)
      }
    }
    return changed
  }
}
