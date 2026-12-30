// ASYNC-TRADE.md phase A: an item from a character's Merchant Tab, as the le-trade-bridge mod describes it (MerchantShops.cs),
// becomes an LE.trade Item: the same lines, trade ids, properties and stats a generated item has, so search and Fair Value
// work on it. The inverse of item-spec.ts (toGiveSpec).
import { asSection, sectionLines, slotOf } from './generator.ts'
import { affixRules, baseByName, baseTier, catalogBases, effectOf, withEffect, catalogMods, computeProps, computeStats, findCatalogUnique, pools, renderMod, uniqueOnlyBase, veiledMods, type CatalogMod } from './catalog.ts'
import { gemByName, gemItem } from './gems.ts'
import { miscEntry, miscItem } from './misc.ts'
import { idolBaseById, idolBaseByName, idolModById } from './idols.ts'
import { buildMercenaryFromGame, MERCENARY_WARRANT_BASE, MERCENARY_WARRANT_NAME } from './mercenary.ts'
import { BEAST_ORB_BASE, BEAST_ORB_NAME, buildBeastFromGame } from './beasts.ts'
import type { Item, ItemMod } from './types.ts'

export interface GameMod { id: string; section: 'implicit' | 'explicit' | 'enchant' | 'scourge' | 'hidden'; values: number[] }
/** The item as the mod writes it (base and mods by their game data ids). */
export interface GameItem {
  base: string | null; baseName: string | null; name: string | null
  rarity: 'normal' | 'magic' | 'rare' | 'unique'
  ilvl: number; quality: number; identified: boolean; corrupted: boolean; mirrored: boolean; split: boolean; synthesised: boolean
  /** The first this many explicit mods are fractured. */
  fractured: number
  stack: number
  /** Skill gem level (from experience), null/undefined for non-gems. */
  gemLevel?: number | null
  influences: string[]
  /** Socket groups, e.g. ["RGB", "G"]. */
  sockets: string[]
  mods: GameMod[]
  /** Optional Valdo Map metadata exported by MerchantShops.Describe. */
  valdo?: { reward?: string; foil?: number; area?: string; areaHash?: number }
  /** Optional Mercenary Warrant metadata exported by MerchantShops.Describe. */
  mercenary?: { buildHash?: number; className?: string; buildName?: string; level?: number; infamous?: boolean; firstNameHash?: number; secondNameHash?: number; flavourHash?: number; skills?: string[]; skillHashes?: number[] }
  /** Optional itemised Bestiary beast metadata exported by MerchantShops.Describe. */
  beast?: { capturableRow?: number; varietyRow?: number; varietyHash?: number; name?: string; level?: number; red?: boolean }
}

export class GameItemError extends Error {}

const baseById = new Map(catalogBases.map(b => [b.id, b]))
const veiledById = new Map(veiledMods.map(v => [v.id, v]))

/** An LE.trade Item with this id from a Merchant Tab item; throws GameItemError for what LE.trade does not trade. */
export function fromGameItem(g: GameItem, id: string): Item {
  // Skill and support gems (MerchantShops.Describe sends gemLevel).
  if (g.gemLevel != null || (g.base && g.base.startsWith('Metadata/Items/Gems/'))) {
    const gemName = g.name ?? g.baseName ?? ''
    const gem = gemByName.get(gemName) ?? (g.base ? gemByName.get(g.baseName ?? '') : undefined)
    if (!gem) throw new GameItemError(`${gemName || g.base || 'gem'}: LE.trade does not trade this gem`)
    return { ...gemItem(gem, Math.max(1, g.gemLevel ?? 1), g.quality, g.corrupted), id }
  }
  // Mercenary Warrants (always supported regardless of league).
  if (g.base === MERCENARY_WARRANT_BASE || g.mercenary) {
    const meta = buildMercenaryFromGame(g.mercenary ?? { level: g.ilvl })
    if (meta) {
      return {
        id, name: `${meta.infamous ? 'Infamous ' : ''}${meta.buildName}`, baseType: MERCENARY_WARRANT_NAME,
        slot: 'map', category: 'mercenary', class: 'MercenaryWarrant', rarity: meta.infamous ? 'unique' : 'rare',
        ilvl: meta.level, w: 1, h: 1, meta: false, mercenary: meta, stats: {},
        mods: meta.skills.map((s, idx) => ({ id: `merc_skill_${idx}`, name: s, kind: 'prefix' as const, tier: 1, level: meta.level, values: [], lines: [{ text: `Skill: ${s}` }] })),
      }
    }
  }
  // Itemised Bestiary beasts (Imprinted Bestiary Orb).
  if (g.base === BEAST_ORB_BASE || g.beast) {
    const meta = buildBeastFromGame(g.beast ?? { name: g.name ?? undefined, level: g.ilvl })
    if (meta) {
      const lines: { text: string }[] = []
      if (meta.family) lines.push({ text: `Family: ${meta.family}` })
      if (meta.group) lines.push({ text: `Group: ${meta.group}` })
      if (meta.genus) lines.push({ text: `Genus: ${meta.genus}` })
      if (meta.recipe) lines.push({ text: meta.recipe })
      return {
        id, name: meta.name, baseType: BEAST_ORB_NAME,
        slot: 'misc', category: 'monster.beast', class: 'Captured Beast', rarity: 'rare',
        ilvl: meta.level, w: 1, h: 1, meta: false, beast: meta, stats: {},
        mods: lines.map((l, idx) => ({ id: `beast_info_${idx}`, name: '', kind: 'prefix' as const, tier: 0, level: meta.level, values: [], lines: [l] })),
      }
    }
  }
  // Atlas Idols (ALWAYS supported for player-owned items regardless of LE_IDOLS).
  const idolBase = (g.base ? idolBaseById.get(g.base) : undefined) ?? (g.baseName ? idolBaseByName.get(g.baseName) : undefined)
  if (idolBase) {
    const mods: ItemMod[] = g.mods.filter(m => m.section === 'explicit').map(m => {
      const def = idolModById.get(m.id)
      const text = def ? def.stats.map((s, idx) => `${s.id.replace(/^map_/, '').replace(/_/g, ' ')}: ${m.values[idx] ?? s.min}`).join('; ') : m.id
      return { id: m.id, name: def?.name ?? '', kind: def?.kind ?? 'prefix', tier: 1, level: def?.level ?? 68, values: m.values, lines: [{ text }] }
    })
    return {
      id, name: g.name ?? idolBase.name, baseType: idolBase.name, slot: 'jewel', category: 'idol', class: 'AtlasRelic',
      rarity: g.rarity === 'magic' || g.rarity === 'rare' ? g.rarity : 'normal',
      ilvl: g.ilvl || idolBase.dropLevel, w: idolBase.w, h: idolBase.h, meta: false, mods, stats: {},
      ...(g.corrupted ? { corrupted: true } : {}), ...(g.identified ? {} : { identified: false as const }),
    }
  }
  // Corpses, embers, fragments, logbooks ... (misc.ts): priced by base (a unique relic by its name), contents not read.
  const rawName = g.name?.trim() || null
  const misc = g.base ? miscEntry(g.base, g.rarity === 'unique' ? rawName : undefined) : undefined
  if (misc) return miscItem(misc, id, g.ilvl || misc.ilvl)
  const isFoulbornName = !!rawName && /^Foulborn /i.test(rawName)
  const uName = (rawName ?? '').replace(/^Foulborn /i, '')
  const matchedUnique = g.rarity === 'unique'
    ? findCatalogUnique(uName, g.base, g.baseName)
    : undefined
  const base = (g.base ? baseById.get(g.base) : undefined)
    ?? (g.baseName ? baseByName.get(g.baseName) : undefined)
    ?? (matchedUnique ? uniqueOnlyBase(matchedUnique) : undefined)
  if (!base) throw new GameItemError(`${g.name ?? g.baseName ?? g.base ?? 'item'}: LE.trade does not trade ${g.baseName ?? g.base ?? 'this'}`)
  // Maps: tier from the base ("Map (Tier 7)"); the blight implicit makes it a Blighted / Blight-ravaged map (maps.ts).
  const blight = g.mods.some(m => m.id === 'UberInfectedMap__') ? 'ravaged' as const : g.mods.some(m => m.id === 'InfectedMap') ? 'blighted' as const : undefined
  if (blight) g = { ...g, mods: g.mods.filter(m => m.id !== 'InfectedMap' && m.id !== 'UberInfectedMap__') }
  const unique = matchedUnique
  const crafted = new Set((base.crafted ? pools[base.crafted] ?? [] : []).map(e => e.mod))
  // Experimental bases: the game stores raw rolls; the tooltip (and trade) shows them with the base's mod effect.
  const rules = affixRules(base.implicits)

  const modOf = (m: GameMod, kind: ItemMod['kind']): ItemMod => {
    const veiled = veiledById.get(m.id)
    if (veiled) {
      const gen = veiled.generation
      return { id: m.id, name: veiled.name, kind: gen === 1 ? 'prefix' : 'suffix', tier: 0, level: 60, values: m.values, veiled: true,
        lines: [{ text: gen === 1 ? 'Veiled Prefix' : 'Veiled Suffix', ...(veiled.trade ? { trade: veiled.trade, value: 1 } : {}) }] }
    }
    const def: CatalogMod | undefined = catalogMods.get(m.id)
    // A mod the catalog does not know still shows: by its id, without a trade id.
    if (!def) return { id: m.id, name: '', kind, tier: 0, level: 1, values: m.values, lines: [{ text: m.id }] }
    // Tier on this base (as the game numbers it); mods outside its pools keep the catalog's number.
    const t = kind === 'implicit' ? undefined : baseTier(base, def.id)
    const tier = t?.tier ?? def.tier, tierCount = t ? t.tierCount : def.tierCount
    return { id: def.id, name: def.name, kind, tier, ...(tierCount ? { tierCount } : {}), level: def.level,
      values: m.values, lines: sectionLines(renderMod(def, withEffect(m.values, effectOf(rules, kind))), kind) }
  }
  const kindOf = (m: GameMod): ItemMod['kind'] => {
    if (g.rarity === 'unique') return 'prefix' // unique mods are neither: 'prefix' only marks them explicit
    const gen = catalogMods.get(m.id)?.generation ?? veiledById.get(m.id)?.generation
    return gen === 2 ? 'suffix' : 'prefix'
  }

  // Cluster jewels: passive count + theme, and jewel sockets, are written from the base's data (as generator.ts does).
  const clusterEnchant = (m: GameMod): ItemMod | null => {
    const c = base.cluster
    if (!c) return null
    if (m.id === 'JewelExpansionPassiveNodes') {
      // LocalExile stores 1-based PassiveTreeExpansionSkills row (row + 1, 0 = none); bases.json themes use 0-based row.
      const row = (m.values[0] ?? 0) - 1
      const theme = c.themes.find(t => t.row === row)
      const n = m.values[1] ?? 0
      return { id: m.id, name: '', kind: 'implicit', tier: 0, level: 1, values: [row, n], lines: [
        { text: `Adds ${n} Passive Skills`, ...(c.passivesTrade ? { trade: c.passivesTrade, value: n } : {}) },
        ...(theme?.lines ?? []).map((l, i) => ({ text: l, ...(i === 0 && theme!.trade ? { trade: theme!.trade, value: 1 } : {}) })),
      ] }
    }
    if (m.id === c.socketMod) {
      const n = m.values[0] ?? 0
      return { id: m.id, name: '', kind: 'implicit', tier: 0, level: 1, values: m.values, lines: [
        { text: n === 1 ? '1 Added Passive Skill is a Jewel Socket' : `${n} Added Passive Skills are Jewel Sockets`, ...(c.socketsTrade ? { trade: c.socketsTrade, value: n } : {}) },
      ] }
    }
    return null
  }
  const enchants = g.mods.filter(m => m.section === 'enchant').map(m => clusterEnchant(m) ?? modOf(m, 'implicit'))
  const implicits = g.mods.filter(m => m.section === 'implicit').map(m => modOf(m, 'implicit'))
  const mods = g.mods.filter(m => m.section === 'explicit' || m.section === 'scourge').map((m, i) => {
    let mod = modOf(m, kindOf(m))
    if (i < g.fractured) mod = { ...asSection(mod, 'fractured'), fractured: true }
    else if (crafted.has(m.id)) mod = { ...asSection(mod, 'crafted'), crafted: true }
    if (unique?.foulborn?.includes(m.id)) mod = { ...mod, mutated: true }
    return mod
  })
  const eldritch = implicits.some(m => { const gen = catalogMods.get(m.id)?.generation; return gen === 28 || gen === 29 })

  const category = unique?.category ?? base.category
  // Resolve unique variant (crucial for Forbidden Flame / Flesh pricing and multi-variant uniques).
  let variant: string | undefined
  if (unique) {
    if (unique.name === 'Forbidden Flame' || unique.name === 'Forbidden Flesh') {
      for (const m of mods) {
        for (const l of m.lines) {
          const hit = /^Allocates (.+?) if you have the matching modifier/i.exec(l.text)
          if (hit) { variant = hit[1]; break }
        }
        if (variant) break
      }
    } else if (unique.variants?.length) {
      const modIds = new Set(g.mods.map(m => m.id))
      let best: { name: string; score: number } | undefined
      for (const v of unique.variants) {
        const vMods = v.mods.map(x => typeof x === 'string' ? x : x.mod)
        if (!vMods.length) continue
        const score = vMods.filter(id => modIds.has(id)).length
        if (score > 0 && (!best || score > best.score)) best = { name: v.name, score }
      }
      if (best) variant = best.name
    }
  }
  const magicName = [mods.find(m => m.kind === 'prefix')?.name, base.name, mods.find(m => m.kind === 'suffix')?.name].filter(Boolean).join(' ')
  const canonicalUniqueName = unique ? (isFoulbornName ? `Foulborn ${unique.name}` : unique.name) : rawName
  const name = g.rarity === 'normal' ? base.name : g.rarity === 'magic' ? magicName : canonicalUniqueName ?? base.name
  const reqLevel = Math.max(base.dropLevel, ...mods.map(m => Math.floor(m.level * 0.8)))
  const scale = base.dropLevel ? reqLevel / base.dropLevel : 1
  const influences = g.influences.length ? Object.fromEntries(g.influences.map(i => [i, true as const])) : undefined
  const item: Item = {
    id, name, baseType: base.name, class: base.class, category,
    slot: g.rarity === 'unique' ? 'unique' : slotOf(category), rarity: g.rarity,
    ...(variant ? { variant } : {}),
    ilvl: g.ilvl, w: unique?.w ?? base.w, h: unique?.h ?? base.h, meta: false, icon: unique?.icon ?? base.icon,
    implicits, mods,
    ...(g.identified ? {} : { identified: false as const }),
    ...(influences ? { influences } : {}), ...(g.fractured > 0 ? { fractured: true } : {}), ...(g.corrupted ? { corrupted: true } : {}),
    ...(eldritch ? { eldritch: true } : {}), ...(g.synthesised ? { synthesised: true } : {}), ...(g.mirrored ? { mirrored: true } : {}), ...(g.split ? { split: true } : {}),
    ...(mods.some(m => m.veiled) ? { veiled: true } : {}), ...(mods.some(m => m.mutated) ? { foulborn: true } : {}),
    ...(enchants.length ? { enchants } : {}),
    ...(base.quality ? { quality: g.quality } : {}),
    ...(g.sockets.length ? { sockets: g.sockets } : {}),
    req: { level: reqLevel, str: Math.round(base.req.str * scale), dex: Math.round(base.req.dex * scale), int: Math.round(base.req.int * scale) },
  }
  const tier = base.category === 'map' ? Number(/Tier (\d+)/.exec(base.name)?.[1] ?? (base.name === 'Valdo Map' ? 17 : 0)) : 0
  if (tier) {
    const isValdo = base.name === 'Valdo Map' || !!g.valdo?.reward
    if (isValdo && g.valdo?.reward) {
      const rewardUnique = findCatalogUnique(g.valdo.reward.replace(/^Foulborn /i, ''))
      const rewardItem: Item | undefined = rewardUnique ? {
        id: `${id}:reward`, name: g.valdo.reward, baseType: rewardUnique.base, class: rewardUnique.category,
        category: rewardUnique.category, slot: 'unique', rarity: 'unique', ilvl: 84, w: rewardUnique.w, h: rewardUnique.h,
        meta: false, icon: rewardUnique.icon,
      } : undefined
      const isVoid = g.mods.some(m => m.id === 'MapSupporterVoidOnDeath' || /void/i.test(m.id))
      item.map = {
        tier: 17,
        ...(blight ? { blight } : {}),
        valdo: {
          rewardName: g.valdo.reward,
          foil: g.valdo.foil ?? 1,
          ...(g.valdo.area ? { areaId: g.valdo.area } : {}),
          ...(g.valdo.areaHash != null ? { areaHash: g.valdo.areaHash } : {}),
          isVoid,
        },
        ...(rewardItem ? { reward: rewardItem } : {}),
      }
    } else {
      item.map = { tier, ...(blight ? { blight } : {}) }
    }
  }
  item.props = computeProps(item, base)
  item.stats = computeStats(item)
  return item
}
