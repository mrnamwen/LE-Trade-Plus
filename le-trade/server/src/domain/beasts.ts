// Itemised Bestiary beasts (Metadata/Items/Currency/CurrencyItemisedCapturedMonster, "Imprinted Bestiary Orb"):
// LocalExile Bestiary module parity (BestiaryItemise.Imprint / BestiaryCaptures.Beast).
// Real capturable monster rows, variety hashes, families, groups, genera and Blood Altar recipes extracted from client.db.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../paths.ts'
import { league } from './league.ts'
import type { Rng } from './rng.ts'
import type { BeastMeta, Item, ItemMod, Phase } from './types.ts'

export const BEAST_ORB_BASE = 'Metadata/Items/Currency/CurrencyItemisedCapturedMonster'
export const BEAST_ORB_NAME = 'Imprinted Bestiary Orb'

export interface BeastEntry {
  capturableRow: number
  varietyRow: number
  varietyHash: number
  name: string
  family: string
  group: string
  genus: string
  red: boolean
  minLevel: number
  recipe: string
  priceChaos: number
  weight: number
}

interface BeastDb {
  baseId: string
  baseName: string
  icon: string
  beasts: BeastEntry[]
}

export const beastDb = JSON.parse(readFileSync(join(DATA_DIR, 'items', 'beasts.json'), 'utf8')) as BeastDb
export const beastByName = new Map(beastDb.beasts.map(b => [b.name.toLowerCase(), b]))
export const beastByVarietyHash = new Map(beastDb.beasts.map(b => [b.varietyHash, b]))
export const beastByCapturableRow = new Map(beastDb.beasts.map(b => [b.capturableRow, b]))

export function beastPriceChaos(meta: BeastMeta, day = 0): number {
  const entry = beastByCapturableRow.get(meta.capturableRow)
    ?? beastByVarietyHash.get(meta.varietyHash)
    ?? beastByName.get(meta.name.toLowerCase())
  if (!entry) return meta.red ? 10 : 2
  // Slight gentle demand ramp as league day progresses (crafting beasts rise slightly after league start).
  const dayFactor = day <= 0 ? 0.85 : Math.min(1.25, 0.85 + Math.min(day, 20) * 0.02)
  return Math.max(1, Math.round(entry.priceChaos * dayFactor * league().priceFactor(entry.name)))
}

function beastMods(meta: BeastMeta): ItemMod[] {
  const lines: { text: string }[] = []
  if (meta.family) lines.push({ text: `Family: ${meta.family}` })
  if (meta.group) lines.push({ text: `Group: ${meta.group}` })
  if (meta.genus) lines.push({ text: `Genus: ${meta.genus}` })
  if (meta.recipe) lines.push({ text: meta.recipe })
  return lines.map((l, idx) => ({
    id: `beast_info_${idx}`,
    name: '',
    kind: 'prefix' as const,
    tier: 0,
    level: meta.level,
    values: [],
    lines: [l],
  }))
}

export function generateBeast(rng: Rng, phase: Phase): Item | null {
  if (!beastDb.beasts.length) return null
  const entry = rng.weighted(beastDb.beasts, b => b.weight)
  if (!entry) return null
  const level = rng.int(Math.max(68, entry.minLevel || 68), 83)
  const meta: BeastMeta = {
    capturableRow: entry.capturableRow,
    varietyRow: entry.varietyRow,
    varietyHash: entry.varietyHash,
    name: entry.name,
    family: entry.family,
    group: entry.group,
    ...(entry.genus ? { genus: entry.genus } : {}),
    red: true,
    level,
    ...(entry.recipe ? { recipe: entry.recipe } : {}),
  }
  void phase
  return {
    id: randomUUID(),
    name: entry.name,
    baseType: BEAST_ORB_NAME,
    slot: 'misc',
    category: 'monster.beast',
    class: 'Captured Beast',
    rarity: 'rare',
    ilvl: level,
    w: 1,
    h: 1,
    meta: false,
    ...(beastDb.icon ? { icon: beastDb.icon } : {}),
    beast: meta,
    mods: beastMods(meta),
    stats: {},
  }
}

export function buildBeastFromGame(raw: {
  capturableRow?: number
  varietyRow?: number
  varietyHash?: number
  name?: string
  level?: number
  red?: boolean
}): BeastMeta | null {
  const entry = (raw.capturableRow != null && raw.capturableRow >= 0 ? beastByCapturableRow.get(raw.capturableRow) : undefined)
    ?? (raw.varietyHash ? beastByVarietyHash.get(raw.varietyHash) : undefined)
    ?? (raw.name ? beastByName.get(raw.name.toLowerCase()) : undefined)
  const name = raw.name || entry?.name || 'Captured Beast'
  return {
    capturableRow: entry?.capturableRow ?? raw.capturableRow ?? -1,
    varietyRow: entry?.varietyRow ?? raw.varietyRow ?? 0,
    varietyHash: entry?.varietyHash ?? raw.varietyHash ?? 0,
    name,
    family: entry?.family ?? '',
    group: entry?.group ?? '',
    ...(entry?.genus ? { genus: entry.genus } : {}),
    red: raw.red ?? entry?.red ?? false,
    level: Math.max(1, Math.min(100, raw.level ?? entry?.minLevel ?? 83)),
    ...(entry?.recipe ? { recipe: entry.recipe } : {}),
  }
}
