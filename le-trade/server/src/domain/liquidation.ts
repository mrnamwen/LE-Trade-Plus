// Bulk Stash Liquidation ("TFT-style Bulk Sell"):
// Four tiers:
//   - instant:     85% of Faustus value, immediate payout
//   - standard:    90% of Faustus value, 2-5 min
//   - patient:     94% of Faustus value, 10-25 min
//   - consignment: 100% of Faustus value, 30-45 min
// Raw currencies (Chaos, Divine, Mirror, Exalted, Hinekora's Lock, Sacred Orb) are EXCLUDED by default
// unless explicitly opted in. Removal is strictly tab-scoped on the bridge (TakeFromTabs).
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { exchangeChaos, exchangeData } from './faustus.ts'
import { league } from './league.ts'
import { rewardOf } from './services.ts'
import type { EventBus } from './event-bus.ts'
import type { Market } from './market.ts'
import type { StashSnapshot } from './wealth.ts'

export type LiquidationTierId = 'instant' | 'standard' | 'patient' | 'consignment'

export interface LiquidationTier {
  id: LiquidationTierId
  label: string
  rate: number
  minMinutes: number
  maxMinutes: number
}

export const LIQUIDATION_TIERS: Record<LiquidationTierId, LiquidationTier> = {
  instant:     { id: 'instant',     label: 'Instant',     rate: 0.85, minMinutes: 0,  maxMinutes: 0 },
  standard:    { id: 'standard',    label: 'Standard',    rate: 0.90, minMinutes: 2,  maxMinutes: 5 },
  patient:     { id: 'patient',     label: 'Patient',     rate: 0.94, minMinutes: 10, maxMinutes: 25 },
  consignment: { id: 'consignment', label: 'Consignment', rate: 1.00, minMinutes: 30, maxMinutes: 45 },
}

export const LIQUIDATION_TIER_LIST: LiquidationTier[] = [
  LIQUIDATION_TIERS.instant,
  LIQUIDATION_TIERS.standard,
  LIQUIDATION_TIERS.patient,
  LIQUIDATION_TIERS.consignment,
]

/** High-value core currencies excluded by default so players cannot accidentally wipe their liquid currency. */
export const RAW_CURRENCY_DEFAULT_EXCLUDE = new Set<string>([
  'Metadata/Items/Currency/CurrencyRerollRare',       // Chaos Orb
  'Metadata/Items/Currency/CurrencyModValues',        // Divine Orb
  'Metadata/Items/Currency/CurrencyDuplicate',        // Mirror of Kalandra
  'Metadata/Items/Currency/CurrencyAddModToRare',     // Exalted Orb
  'Metadata/Items/Currency/CurrencyHinekorasLock',    // Hinekora's Lock
  'Metadata/Items/Currency/CurrencyRerollDefences',   // Sacred Orb
  'Metadata/Items/Currency/CurrencyUpgradeToRare',    // Orb of Alchemy
  'Metadata/Items/Currency/CurrencyConvertToNormal',  // Orb of Scouring
  'Metadata/Items/Currency/CurrencyRerollMagic',      // Orb of Alteration
  'Metadata/Items/Currency/CurrencyAddModToMagic',    // Orb of Augmentation
  'Metadata/Items/Currency/CurrencyUpgradeMagicToRare', // Regal Orb
  'Metadata/Items/Currency/CurrencyMirrorShard',      // Mirror Shard
  'Metadata/Items/Currency/CurrencyChaosShard',       // Chaos Shard
])

export interface LiquidationLine {
  type: string
  name: string
  category: string
  qty: number
  eachChaos: number
  grossChaos: number
  tabs: number[]
}

export interface LiquidationPreviewOptions {
  tabIds: number[]
  categories?: string[]
  excludeTypes?: string[]
  includeTypes?: string[]
  minStackChaos?: number
  tier: LiquidationTierId
  includeRawCurrency?: boolean
}

export interface LiquidationPreview {
  tier: LiquidationTier
  tabIds: number[]
  lines: LiquidationLine[]
  grossChaos: number
  netChaos: number
  payout: { currency: string; amount: number }[]
  payoutText: string
  totalStacks: number
  estimatedMinutes: [number, number]
}

export interface LiquidationRow {
  id: string
  owner: string
  account: string
  league: string
  tier: LiquidationTierId
  status: 'pending' | 'paid'
  rate: number
  grossChaos: number
  netChaos: number
  items: LiquidationLine[]
  tabs: number[]
  createdAt: number
  dueAt: number
  paidAt: number | null
}

function formatPayout(payout: { currency: string; amount: number }[]): string {
  if (!payout.length) return '0 chaos'
  return payout.map(p => `${p.amount} ${p.currency === 'divine' ? 'div' : 'c'}`).join(' + ')
}

export function previewLiquidation(
  snapshot: StashSnapshot,
  market: Market,
  divineChaos: number,
  opts: LiquidationPreviewOptions,
  now = Date.now(),
): LiquidationPreview {
  const tier = LIQUIDATION_TIERS[opts.tier] ?? LIQUIDATION_TIERS.instant
  const allowedTabs = new Set(opts.tabIds)
  const catFilter = opts.categories?.length ? new Set(opts.categories) : null
  const exclude = new Set(opts.excludeTypes ?? [])
  const includeOnly = opts.includeTypes?.length ? new Set(opts.includeTypes) : null
  const minStack = Math.max(0, opts.minStackChaos ?? 0)
  const day = market.leagueDayAt(now)
  const seed = league().seed

  const agg = new Map<string, LiquidationLine>()
  for (const tab of snapshot.tabs) {
    if (!allowedTabs.has(tab.tab) || tab.hidden) continue
    for (const entry of tab.items) {
      const base = entry.item.base
      if (!base) continue
      if (exclude.has(base)) continue
      if (includeOnly && !includeOnly.has(base)) continue
      if (!opts.includeRawCurrency && RAW_CURRENCY_DEFAULT_EXCLUDE.has(base)) continue
      const ex = exchangeData?.items[base]
      if (!ex) continue
      if (catFilter && !catFilter.has(ex.cat)) continue
      const each = exchangeChaos(base, day, seed)
      if (each == null || each <= 0) continue
      const qty = Math.max(1, entry.item.stack || 1)
      const existing = agg.get(base)
      if (existing) {
        existing.qty += qty
        existing.grossChaos = +(existing.qty * existing.eachChaos).toFixed(2)
        if (!existing.tabs.includes(tab.tab)) existing.tabs.push(tab.tab)
      } else {
        agg.set(base, {
          type: base,
          name: ex.name,
          category: ex.cat,
          qty,
          eachChaos: +each.toFixed(3),
          grossChaos: +(qty * each).toFixed(2),
          tabs: [tab.tab],
        })
      }
    }
  }

  const lines = [...agg.values()]
    .filter(l => l.grossChaos >= minStack)
    .sort((a, b) => b.grossChaos - a.grossChaos)

  const grossChaos = Math.round(lines.reduce((s, l) => s + l.grossChaos, 0) * 100) / 100
  const netChaos = Math.max(0, Math.round(grossChaos * tier.rate))
  const payout = netChaos >= 1 ? rewardOf(netChaos, divineChaos) : []
  return {
    tier,
    tabIds: [...allowedTabs].sort((a, b) => a - b),
    lines,
    grossChaos,
    netChaos,
    payout,
    payoutText: formatPayout(payout),
    totalStacks: lines.reduce((s, l) => s + l.qty, 0),
    estimatedMinutes: [tier.minMinutes, tier.maxMinutes],
  }
}

export class Liquidations {
  constructor(private db: DatabaseSync, private bus: EventBus | null = null) {
    db.exec(`CREATE TABLE IF NOT EXISTS wealth_liquidations (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL, league TEXT NOT NULL,
      tier TEXT NOT NULL, status TEXT NOT NULL, rate REAL NOT NULL,
      gross_chaos REAL NOT NULL, net_chaos REAL NOT NULL,
      items_json TEXT NOT NULL, tabs_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, due_at INTEGER NOT NULL, paid_at INTEGER
    )`)
  }

  private toRow(r: Record<string, unknown>): LiquidationRow {
    return {
      id: String(r.id),
      owner: String(r.owner),
      account: String(r.account),
      league: String(r.league),
      tier: String(r.tier) as LiquidationTierId,
      status: String(r.status) as 'pending' | 'paid',
      rate: Number(r.rate),
      grossChaos: Number(r.gross_chaos),
      netChaos: Number(r.net_chaos),
      items: JSON.parse(String(r.items_json)) as LiquidationLine[],
      tabs: JSON.parse(String(r.tabs_json)) as number[],
      createdAt: Number(r.created_at),
      dueAt: Number(r.due_at),
      paidAt: r.paid_at == null ? null : Number(r.paid_at),
    }
  }

  list(owner: string): LiquidationRow[] {
    const rows = this.db.prepare('SELECT * FROM wealth_liquidations WHERE owner = ? ORDER BY created_at DESC LIMIT 30').all(owner) as Record<string, unknown>[]
    return rows.map(r => this.toRow(r))
  }

  record(owner: string, account: string, leagueName: string, preview: LiquidationPreview, now = Date.now(), rollFn: () => number = Math.random): LiquidationRow {
    const tier = preview.tier
    const immediate = tier.id === 'instant'
    const delayMin = immediate ? 0 : tier.minMinutes + rollFn() * (tier.maxMinutes - tier.minMinutes)
    const row: LiquidationRow = {
      id: `liq-${randomUUID().slice(0, 12)}`,
      owner, account, league: leagueName,
      tier: tier.id,
      status: immediate ? 'paid' : 'pending',
      rate: tier.rate,
      grossChaos: preview.grossChaos,
      netChaos: preview.netChaos,
      items: preview.lines,
      tabs: preview.tabIds,
      createdAt: now,
      dueAt: now + Math.round(delayMin * 60_000),
      paidAt: immediate ? now : null,
    }
    this.save(row)
    return row
  }

  save(row: LiquidationRow): void {
    this.db.prepare(`INSERT OR REPLACE INTO wealth_liquidations (
      id, owner, account, league, tier, status, rate, gross_chaos, net_chaos,
      items_json, tabs_json, created_at, due_at, paid_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.owner, row.account, row.league, row.tier, row.status, row.rate,
      row.grossChaos, row.netChaos, JSON.stringify(row.items), JSON.stringify(row.tabs),
      row.createdAt, row.dueAt, row.paidAt,
    )
  }

  duePending(now = Date.now()): LiquidationRow[] {
    const rows = this.db.prepare("SELECT * FROM wealth_liquidations WHERE status = 'pending' AND due_at <= ?").all(now) as Record<string, unknown>[]
    return rows.map(r => this.toRow(r))
  }

  markPaid(row: LiquidationRow, payoutText: string, now = Date.now()): LiquidationRow {
    const paid: LiquidationRow = { ...row, status: 'paid', paidAt: now }
    this.save(paid)
    this.bus?.emit('liquidation', {
      id: paid.id, tier: paid.tier, status: 'paid', netChaos: paid.netChaos, payoutText,
      message: `${LIQUIDATION_TIERS[paid.tier].label} bulk sale paid out: ${payoutText} (in Faustus's Earnings).`,
    }, paid.account)
    return paid
  }
}
