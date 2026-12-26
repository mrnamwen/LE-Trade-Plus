// Atlas Idols (AtlasRelic1x1..AtlasRelic2x2): Domain 37 MapRelic* mods extracted from LocalExile client.db.
// Player-owned Idols ALWAYS parse, price-check, value in Wealth, and sell in Merchant Tabs.
// Simulated market Idol listings are gated strictly on auto-detected LE_IDOLS=1 (no manual config toggle).
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../paths.ts'
import type { Rng } from './rng.ts'
import type { Item, ItemMod } from './types.ts'

export interface IdolBaseDef {
  row: number
  id: string
  name: string
  w: number
  h: number
  dropLevel: number
  tags: string[]
}

export interface IdolModDef {
  id: string
  name: string
  kind: 'prefix' | 'suffix'
  level: number
  families: number[]
  stats: { id: string; min: number; max: number }[]
  spawn: [string, number][]
  mechanic: string
  text: string
}

interface IdolDb { bases: IdolBaseDef[]; mods: IdolModDef[] }

export const idolDb = JSON.parse(readFileSync(join(DATA_DIR, 'items', 'idols.json'), 'utf8')) as IdolDb
export const idolBaseByName = new Map(idolDb.bases.map(b => [b.name, b]))
export const idolBaseById = new Map(idolDb.bases.map(b => [b.id, b]))
export const idolModById = new Map(idolDb.mods.map(m => [m.id, m]))

/** Auto-detected from the bridge mod (`LE_IDOLS=1`), never a manual config option. */
export const idolsMarketEnabled = () => process.env.LE_IDOLS === '1'

const SIZE_BASE_CHAOS: Record<string, number> = {
  'Minor Idol': 5,     // 1x1
  'Kamasan Idol': 12,  // 1x2
  'Noble Idol': 12,    // 2x1
  'Totemic Idol': 20,  // 1x3
  'Burial Idol': 20,   // 3x1
  'Conqueror Idol': 45,// 2x2
}

const HOT_MECHANICS: Record<string, number> = {
  Abyss: 1.5, Harvest: 1.6, Strongbox: 1.7, Scarab: 1.65, 'Map Effect': 1.8,
  'Pack Size': 1.45, Quantity: 1.4, Breach: 1.35, Legion: 1.35, Expedition: 1.4,
  Delirium: 1.45, Essence: 1.35, Ritual: 1.3, Beyond: 1.35, Harbinger: 1.3,
}

export function idolFairValueChaos(item: Item): number {
  const base = SIZE_BASE_CHAOS[item.baseType] ?? 10
  const mods = item.mods ?? []
  if (!mods.length) return base
  const mechanics = new Map<string, number>()
  let mechScore = 0
  for (const m of mods) {
    const def = idolModById.get(m.id)
    const mech = def?.mechanic ?? 'General'
    mechanics.set(mech, (mechanics.get(mech) ?? 0) + 1)
    mechScore += HOT_MECHANICS[mech] ?? 0.9
  }
  // Double/triple matching Atlas mechanic synergy (e.g. double Harvest/Strongbox/Scarab).
  let maxSame = 0
  for (const [mech, cnt] of mechanics) {
    if (mech !== 'General' && cnt > maxSame) maxSame = cnt
  }
  const synergyMult = maxSame >= 3 ? 4.5 : maxSame === 2 ? 2.4 : 1.0
  const rarityMult = item.rarity === 'rare' ? 1.25 : 1.0
  return Math.max(2, Math.round(base * (0.6 + mechScore * 0.55) * synergyMult * rarityMult))
}

function poolForIdol(base: IdolBaseDef, ilvl: number): { def: IdolModDef; weight: number }[] {
  const tags = new Set(base.tags)
  const out: { def: IdolModDef; weight: number }[] = []
  for (const m of idolDb.mods) {
    if (m.level > ilvl) continue
    let w = 0
    for (const [t, val] of m.spawn) {
      if (tags.has(t)) { w = val; break }
    }
    if (w > 0) out.push({ def: m, weight: w })
  }
  return out
}

/** Rolls a Magic or Rare Atlas Idol obeying Jewel affix caps (max 2 prefixes, max 2 suffixes). */
export function generateIdol(rng: Rng): Item | null {
  if (!idolDb.bases.length) return null
  const base = rng.pick(idolDb.bases)
  const ilvl = rng.int(Math.max(68, base.dropLevel), 85)
  const rarity: 'magic' | 'rare' = rng.next() < 0.35 ? 'magic' : 'rare'
  const maxPre = rarity === 'magic' ? 1 : 2
  const maxSuf = rarity === 'magic' ? 1 : 2
  const count = rarity === 'magic' ? rng.int(1, 2) : rng.int(3, 4)

  const pool = poolForIdol(base, ilvl)
  if (!pool.length) return null
  let pre = 0, suf = 0
  const usedFams = new Set<number>()
  const mods: ItemMod[] = []
  for (let i = 0; i < count; i++) {
    const open = pool.filter(e => {
      if (e.def.families.some(f => usedFams.has(f))) return false
      return e.def.kind === 'prefix' ? pre < maxPre : suf < maxSuf
    })
    if (!open.length) break
    const picked = rng.weighted(open, e => e.weight)
    if (!picked) break
    picked.def.families.forEach(f => usedFams.add(f))
    if (picked.def.kind === 'prefix') pre++
    else suf++
    const values = picked.def.stats.map(s => rng.int(Math.min(s.min, s.max), Math.max(s.min, s.max)))
    const text = picked.def.stats.map((s, idx) => `${s.id.replace(/^map_/, '').replace(/_/g, ' ')}: ${values[idx]}`).join('; ')
    mods.push({
      id: picked.def.id,
      name: picked.def.name,
      kind: picked.def.kind,
      tier: 1,
      level: picked.def.level,
      values,
      lines: [{ text }],
    })
  }
  const name = rarity === 'rare' && mods.length ? `${mods[0].name || 'Ancient'} ${base.name}` : base.name
  return {
    id: randomUUID(),
    name,
    baseType: base.name,
    slot: 'jewel',
    category: 'idol',
    class: 'AtlasRelic',
    rarity,
    ilvl,
    w: base.w,
    h: base.h,
    meta: false,
    mods,
    stats: {},
  }
}
