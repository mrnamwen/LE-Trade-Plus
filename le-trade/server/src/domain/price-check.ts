// PLAN-OVERLAY.md phase 1: POST /api/le/price-check. The game's item text -> what LE.trade makes of it: Fair Value (the
// Cost-to-Recreate model for normal, magic and rare items, poe.ninja day prices for uniques and gems, Faustus's exchange for
// currency), the rare's archetype, its mods as search filters, and the cheapest comparable offers on the market now.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../paths.ts'
import { itemJson } from '../api/item-json.ts'
import { LEAGUE, sellerOf, storedSearch, type SearchBody } from '../api/trade.ts'
import { parseItemText, findBase, matchMods, toGameItem, type ParsedText } from './clipboard-parser.ts'
import { fromGameItem, GameItemError } from './game-item.ts'
import { gemByName, gemItem } from './gems.ts'
import { exchangeChaos, exchangeData } from './faustus.ts'
import { league } from './league.ts'
import { mapTierPrice } from './maps.ts'
import { blightedMapPrice, entryPrice, miscData } from './misc.ts'
import { historyKey, historyLabel, type HistoryPoint } from './history.ts'
import { uniquePriceAt } from './ninja.ts'
import { uniqueByName } from './catalog.ts'
import { fairValueChaos } from './valuation.ts'
import { timelessSummary, type TimelessSummary } from './timeless.ts'
import { idolBaseByName, idolFairValueChaos } from './idols.ts'
import { buildMercenaryFromGame, mercenaryPriceChaos } from './mercenary.ts'
import { BEAST_ORB_NAME, beastByName, beastPriceChaos, buildBeastFromGame } from './beasts.ts'
import { getModProfile, isModUseful } from './mod-profile.ts'
import { estimateCostToRecreate } from './valuation-c2r.ts'
import type { Market } from './market.ts'
import type { Item, ItemMod } from './types.ts'

interface OverlayConfig {
  mapWarnings: { pattern: string; label: string; level: 'deadly' | 'bad' }[]; listings: number; minRollShare: number
  /** No offers at minRollShare: the selected filters' minimums are lowered to these shares, one after the other, before a filter is dropped. */
  relaxShares: number[]
  /** Hours of price history in the card's trend line. */
  historyHours: number
}
const config = JSON.parse(readFileSync(join(DATA_DIR, 'overlay.json'), 'utf8')) as OverlayConfig
const warnRules = config.mapWarnings.map(w => ({ ...w, re: new RegExp(w.pattern, 'i') }))

export interface FilterRow {
  id: string; text: string; value?: number; min?: number
  section: 'implicit' | 'explicit' | 'enchant' | 'pseudo'
  tier?: number; tierCount?: number; modName?: string; kind?: string
  /** Matters to some archetype (rare-matrix.json): selected by default. */
  useful: boolean
  /** How much the mod behind the filter is worth to its best archetype (0..1): the least worth goes first when relaxing. */
  utility: number
  selected: boolean
}
export interface ListingRow {
  id: string; name: string; baseType: string; price: { amount: number; currency: string }; priceChaos: number
  fairValueChaos: number; seller: string; status: string; indexedAt: number
}
export interface ClusterSummary {
  size: 'Large' | 'Medium' | 'Small'
  passives: number
  notables: string[]
  enchant: string
  ilvlTier: string
}

export interface PriceCheck {
  kind: 'item' | 'gem' | 'currency' | 'map' | 'unknown'
  title: string
  /** Fair Value in chaos (null: LE.trade has no price for it). */
  fairValueChaos: number | null
  rates: { divine: number; mirror: number }
  leagueDay: number
  /** Normal, magic and rare items: Cost-to-Recreate's view (build archetype, the mods a buyer searches for, the cheapest
   *  craft path, its steps LocalExile cannot do yet, the price formula step by step). */
  breakdown?: { archetype: string | null; strong: number; strongT1: number; dead: number; path?: string; notInLocalExile?: string[]; formula?: string[] }
  /** Timeless jewel conquered notables, keystone, seed percentile & best socket landmark. */
  timeless?: TimelessSummary
  /** Cluster jewel passive count, notable names, enchant theme & ilvl breakpoint. */
  cluster?: ClusterSummary
  item?: ReturnType<typeof itemJson>
  historyKey?: string
  filters: FilterRow[]
  query?: SearchBody
  listings?: { searchId: string; total: number; rows: ListingRow[] }
  warnings: { line: string; label: string; level: string }[]
  /** Lines of the text that matched no mod LE.trade knows. */
  unmatched: string[]
  /** The text was plain Ctrl+C (summed lines; prefix and suffix not told apart): matches can be off. */
  approximate: boolean
  stack?: { size: number; each: number }
  message?: string
  /** What the search gave up to find offers (lowered minimums, dropped filters), in words. */
  relaxed?: string[]
  /** The market's price trend for the item's history key (hourly averages, chaos). */
  history?: { label: string; points: HistoryPoint[] }
}

export class PriceCheckError extends Error {}

/** A filter's minimum: whole numbers for whole-number stats. */
const minOf = (v: number, share = config.minRollShare) => { const m = v * share; return Number.isInteger(v) || m >= 10 ? Math.floor(m) : Math.floor(m * 10) / 10 }

/** Search filters from an item's mods: one per trade stat (summed as on the trade site), the useful ones selected. */
function filtersOf(item: Item): FilterRow[] {
  const rows = new Map<string, FilterRow>()
  const add = (mods: ItemMod[] | undefined, section: FilterRow['section']) => {
    for (const m of mods ?? []) for (const l of m.lines) {
      if (!l.trade || rows.has(l.trade)) continue
      const value = l.value === undefined ? undefined : item.stats?.[l.trade] ?? l.value
      const useful = section === 'explicit' && !m.veiled && isModUseful(m.id)
      rows.set(l.trade, {
        id: l.trade, text: l.text, section, useful, utility: Math.round((getModProfile(m.id)?.maxUtility ?? 0) * 100) / 100, selected: useful,
        ...(value != null ? { value, ...(value > 0 ? { min: minOf(value) } : {}) } : {}),
        ...(m.tier ? { tier: m.tier } : {}), ...(m.tierCount ? { tierCount: m.tierCount } : {}), ...(m.name ? { modName: m.name } : {}),
        ...(section === 'explicit' ? { kind: m.crafted ? 'crafted' : m.fractured ? 'fractured' : m.kind } : {}),
      })
    }
  }
  add(item.enchants, 'enchant'); add(item.implicits, 'implicit'); add(item.mods, 'explicit')
  for (const [id, text] of [['pseudo.pseudo_total_life', '+# total maximum Life'], ['pseudo.pseudo_total_elemental_resistance', '+#% total Elemental Resistance'],
    ['pseudo.pseudo_total_chaos_resistance', '+#% total Chaos Resistance']] as const) {
    const v = item.stats?.[id]
    if (v) rows.set(id, { id, text: text.replace('#', String(v)), value: v, min: minOf(v), section: 'pseudo', useful: false, utility: 0, selected: false })
  }
  return [...rows.values()]
}

/** The search for comparable offers: same base (or unique; anyBase: any base of the item's category), the selected filters at their minimum. */
export function queryOf(item: Item, filters: FilterRow[], anyBase = false): SearchBody {
  const misc: Record<string, { min?: number; option?: string }> = {}
  if (item.rarity === 'gem') { misc.gem_level = { min: item.gem?.level ?? 1 }; if (item.quality) misc.quality = { min: item.quality } }
  if (item.rarity === 'normal' || item.rarity === 'magic') misc.ilvl = { min: item.ilvl }
  if (item.corrupted) misc.corrupted = { option: 'true' }
  return {
    query: {
      status: { option: 'any' },
      ...(anyBase ? {} : { type: item.rarity === 'gem' ? item.name : item.baseType }),
      ...(item.rarity === 'unique' ? { name: item.name } : {}),
      stats: [{ type: 'and', filters: filters.filter(f => f.selected).map(f => ({ id: f.id, value: f.min != null ? { min: f.min } : {} })) }],
      filters: {
        type_filters: { filters: {
          rarity: { option: item.rarity === 'unique' ? 'unique' : item.rarity === 'gem' ? 'gem' : 'nonunique' },
          ...(anyBase && item.category ? { category: { option: item.category } } : {}),
        } },
        ...(Object.keys(misc).length ? { misc_filters: { filters: misc } } : {}),
      },
    },
    sort: { price: 'asc' },
  }
}

/** The cheapest offers for a search (and its id, for "Open on LE.trade"). */
export function listingsOf(market: Market, body: SearchBody, n = config.listings): NonNullable<PriceCheck['listings']> {
  const { id, ids } = storedSearch(market, body)
  const rows: ListingRow[] = []
  for (const oid of ids.slice(0, n)) {
    const o = market.offers.get(oid)
    if (!o) continue
    const s = sellerOf(o)
    rows.push({ id: o.id, name: o.item.name, baseType: o.item.baseType, price: o.price, priceChaos: o.priceChaos, fairValueChaos: o.fairValueChaos,
      seller: s.account, status: s.status, indexedAt: o.indexedAt })
  }
  return { searchId: id, total: ids.length, rows }
}

const miscByName = new Map(miscData.items.map(e => [e.unique ?? e.name, e]))
// The first of two items with one name (Delirium Orb: the other one is the hard mode's).
const exchangeByName = new Map(Object.entries(exchangeData?.items ?? {}).reverse().map(([id, it]) => [it.name, id]))

/** A divination card Faustus does not trade: its share of the unique a full set turns in for (the line under the stack size). */
function cardReward(raw: string, p: ParsedText, day: number): { name: string; each: number } | null {
  const name = /Stack Size: .*\r?\n-{8,}\r?\n(.+)/.exec(raw)?.[1].trim()
  const unique = name ? uniqueByName.get(name) : undefined
  const price = unique ? uniquePriceAt(unique.name, unique.base, day) : null
  return price && p.stack ? { name: unique!.name, each: price / p.stack.max } : null
}

export function priceCheck(raw: string, market: Market): PriceCheck {
  if (typeof raw !== 'string' || raw.length > 20_000) throw new PriceCheckError('rawText: the item text (at most 20 000 characters)')
  const p = parseItemText(raw)
  if (!p) throw new PriceCheckError('not an item text (copy an item in the game with Ctrl+C or Ctrl+Alt+C)')
  const day = market.leagueDayAt(Date.now())
  const rates = { divine: market.toChaos({ amount: 1, currency: 'divine' }), mirror: market.toChaos({ amount: 1, currency: 'mirror' }) }
  const blank = { rates, leagueDay: day, filters: [], warnings: [], unmatched: [], approximate: !p.advanced }

  // Maps: the mods to look out for, and the tier's price as LE.trade lists maps (maps.ts).
  if (p.mapTier != null || p.itemClass === 'Maps') {
    const warnings = p.modLines.flatMap(line => warnRules.filter(r => r.re.test(line)).map(r => ({ line, label: r.label, level: r.level })))
    // Valdo Maps: parse "Reward: Foil <Unique>" and flag Void maps as deadly!
    const rewardMatch = /Reward:\s*(?:Foil\s+)?(.+)/i.exec(raw)
    const isVoid = /sent to the Void/i.test(raw)
    if (isVoid && !warnings.some(w => /void/i.test(w.label))) {
      warnings.unshift({ line: 'Players who Die in area are sent to the Void', label: 'VOID MAP', level: 'deadly' })
    }
    if (rewardMatch) {
      const rewardName = rewardMatch[1].trim()
      const unique = uniqueByName.get(rewardName)
      const uPrice = unique ? uniquePriceAt(unique.name, unique.base, day) : null
      const fair = uPrice != null ? Math.max(15, Math.round(uPrice * (isVoid ? 0.35 : 0.90))) : null
      return {
        ...blank, kind: 'map', title: p.name ? `${p.name} (${p.typeLine})` : p.typeLine,
        fairValueChaos: fair, warnings,
        message: `Reward: Foil ${rewardName}${isVoid ? ' (VOID)' : ''}`,
      }
    }
    const blight = /^Blight-ravaged /.test(p.typeLine) ? 'ravaged' : /^Blighted /.test(p.typeLine) ? 'blighted' : null
    const fair = p.mapTier != null && p.mapTier <= 16 ? (blight ? Math.round(blightedMapPrice(p.mapTier, blight === 'ravaged', day) ?? 0) || null : mapTierPrice(p.mapTier)) : null
    return { ...blank, kind: 'map', title: p.name ? `${p.name} (${p.typeLine})` : p.typeLine, fairValueChaos: fair, warnings,
      message: warnings.length ? undefined : 'no dangerous map mods' }
  }

  // Itemised Bestiary beasts (Imprinted Bestiary Orb).
  const matchedBeast = beastByName.get(p.typeLine.toLowerCase()) ?? (p.name ? beastByName.get(p.name.toLowerCase()) : undefined)
  if (matchedBeast || p.typeLine === BEAST_ORB_NAME || /\b(?:Family|Genus):\s+/i.test(raw)) {
    const beastName = matchedBeast?.name ?? (p.name && p.typeLine === BEAST_ORB_NAME ? p.name : p.typeLine)
    const meta = buildBeastFromGame({ name: beastName, level: p.ilvl || matchedBeast?.minLevel || 83, red: matchedBeast?.red ?? (p.rarity === 'Rare') })
    if (meta) {
      const query: SearchBody = { query: { status: { option: 'any' }, stats: [{ type: 'and', filters: [] }], type: meta.name }, sort: { price: 'asc' } }
      return {
        ...blank, kind: 'item', title: meta.name,
        fairValueChaos: beastPriceChaos(meta, day),
        query,
        listings: listingsOf(market, query),
        message: meta.recipe || (meta.family ? `${meta.family} · ${meta.group}` : BEAST_ORB_NAME),
        approximate: false,
      }
    }
  }

  // Mercenary Warrants (always price-checked).
  if (/Mercenary Warrant/i.test(p.typeLine) || p.itemClass === 'Mercenary Warrants') {
    const levelMatch = /Level:\s*(\d+)/i.exec(raw)
    const level = levelMatch ? Number(levelMatch[1]) : 83
    const infamous = /Infamous/i.test(raw)
    const skills = p.modLines.map(l => l.replace(/^Skill:\s*/i, '').trim()).filter(Boolean)
    const meta = buildMercenaryFromGame({ buildName: p.name ?? 'Mercenary', level, infamous, skills })
    return {
      ...blank, kind: 'item', title: p.name ? `${p.name}, ${p.typeLine}` : p.typeLine,
      fairValueChaos: meta ? mercenaryPriceChaos(meta) : null,
      message: meta ? `${meta.infamous ? 'Infamous · ' : ''}${meta.className} · Lv ${meta.level}` : undefined,
    }
  }

  // Atlas Idols (ALWAYS price-checked regardless of LE_IDOLS).
  const idolBase = idolBaseByName.get(p.typeLine) ?? idolBaseByName.get(p.typeLine.replace(/^.*\b((?:Minor|Kamasan|Totemic|Noble|Burial|Conqueror) Idol).*$/, '$1'))
  if (idolBase) {
    const fakeItem: Item = {
      id: `pc-idol-${Date.now()}`, name: p.name ?? idolBase.name, baseType: idolBase.name,
      slot: 'jewel', category: 'idol', class: 'AtlasRelic',
      rarity: p.rarity === 'Magic' ? 'magic' : p.rarity === 'Rare' ? 'rare' : 'normal',
      ilvl: p.ilvl || idolBase.dropLevel, w: idolBase.w, h: idolBase.h, meta: false,
      mods: p.modLines.map((l, idx) => ({ id: `idol_line_${idx}`, name: '', kind: 'prefix' as const, tier: 1, level: 68, values: [], lines: [{ text: l }] })),
    }
    return {
      ...blank, kind: 'item', title: p.name ? `${p.name}, ${idolBase.name}` : idolBase.name,
      fairValueChaos: idolFairValueChaos(fakeItem),
      message: `Atlas Idol (${idolBase.w}x${idolBase.h})`,
    }
  }

  // Corpses, embers, incubators, fragments, logbooks, relics ... (misc.ts): their price on the market's league day.
  const misc = miscByName.get(p.rarity === 'Unique' ? p.name ?? '' : p.typeLine)
    ?? (p.rarity === 'Magic' ? miscData.items.find(e => !e.unique && p.typeLine.includes(e.name)) : undefined)
  if (misc && misc.src !== 'exchange') { // on Faustus's exchange: priced as currency below
    const each = entryPrice(misc, day)
    return { ...blank, kind: 'currency', title: misc.unique ?? p.typeLine, fairValueChaos: Math.round(each * (p.stack?.size ?? 1) * 100) / 100,
      ...(p.stack ? { stack: { size: p.stack.size, each: Math.round(each * 1000) / 1000 } } : {}) }
  }

  // Everything Faustus trades (currency, cards, scarabs, essences, fragments ...): his price now.
  const id = exchangeByName.get(p.typeLine)
  if (id || p.rarity === 'Currency' || p.rarity === 'Divination Card' || p.stack) {
    const reward = !id && p.rarity === 'Divination Card' ? cardReward(raw, p, day) : null
    const each = id ? exchangeChaos(id, day, league().seed) : reward?.each ?? null, size = p.stack?.size ?? 1
    return { ...blank, kind: 'currency', title: p.typeLine, fairValueChaos: each != null ? Math.round(each * size * 1000) / 1000 : null,
      ...(each != null && id ? { stack: { size, each: Math.round(each * 1000) / 1000 } } : {}),
      ...(id ? {} : { message: reward ? `Faustus does not trade this card; ${p.stack!.max} of them turn in for ${reward.name}` : 'Faustus does not trade this' }) }
  }

  // Gems: poe.ninja price of their level / quality / corruption.
  if (p.rarity === 'Gem') {
    const g = gemByName.get(p.typeLine) ?? gemByName.get(p.name ?? '')
    if (!g) return { ...blank, kind: 'unknown', title: p.typeLine, fairValueChaos: null, message: 'unknown gem' }
    const item = gemItem(g, p.gemLevel ?? 1, p.quality, p.corrupted)
    const query = queryOf(item, [])
    return { ...blank, kind: 'gem', title: g.name, fairValueChaos: fairValueChaos(item, market.phase), item: itemJson(item, LEAGUE),
      historyKey: historyKey(item), history: historyOf(market, historyKey(item)), query, listings: listingsOf(market, query), approximate: false }
  }

  return checkItem(p, market, blank)
}

function checkItem(p: ParsedText, market: Market, blank: Pick<PriceCheck, 'rates' | 'leagueDay' | 'filters' | 'warnings' | 'unmatched' | 'approximate'>): PriceCheck {
  const base = findBase(p)
  const title = p.name ? `${p.name}, ${p.typeLine}` : p.typeLine
  if (!base) return { ...blank, kind: 'unknown', title, fairValueChaos: null, message: `LE.trade does not trade "${p.typeLine}" (equipment, jewels and flasks only)` }
  const m = matchMods(p, base)
  const g = toGameItem(p, base, m)
  if (!g) return { ...blank, kind: 'unknown', title, fairValueChaos: null, message: `no price for ${p.rarity} items` }
  let item: Item
  try { item = fromGameItem(g, `pc-${Date.now()}`) } catch (e) {
    if (e instanceof GameItemError) return { ...blank, kind: 'unknown', title, fairValueChaos: null, message: e.message }
    throw e
  }
  const explain = item.rarity !== 'unique' && item.identified !== false ? estimateCostToRecreate(item, market.phase) : null
  const fair = fairValueChaos(item, market.phase)
  const filters = item.identified === false ? [] : filtersOf(item)
  const { query, listings, relaxed } = relaxedSearch(item, filters, market)
  const key = historyKey(item)
  const timeless = item.rarity === 'unique' ? timelessSummary(item) ?? undefined : undefined
  const cluster = clusterSummary(item) ?? undefined
  return {
    ...blank, kind: 'item', title, fairValueChaos: fair, item: itemJson(item, LEAGUE), historyKey: key, history: historyOf(market, key),
    ...(relaxed.length ? { relaxed } : {}),
    ...(timeless ? { timeless } : {}),
    ...(cluster ? { cluster } : {}),
    ...(explain ? { breakdown: {
      archetype: explain.archetype || null, strong: explain.targetMods.length, strongT1: explain.targetMods.filter(t => t.tier === 1).length,
      dead: explain.deadMods.length, ...(explain.bestPath ? { path: explain.bestPath } : {}),
      ...(explain.localExileSteps?.length ? { notInLocalExile: explain.localExileSteps } : {}), ...(explain.formula?.length ? { formula: explain.formula } : {}),
    } } : {}),
    filters, query, listings, unmatched: m.unmatched,
    approximate: !p.advanced || m.mods.some(x => !x.exact),
  }
}

/** The comparable offers, relaxed step by step until there are some, as a trade-site user would: (1) any base of the same
 *  category instead of this base (rares and magic items), (2) the selected filters' minimums down to the first relaxShares
 *  share, (3) the selected filter whose mod is worth least to any archetype left out (ties: the higher tier number),
 *  keeping two, (4) the minimums down to the remaining shares. A left-out filter's minimum goes back to the default share,
 *  so ticking it again in the card searches as before. relaxed: the steps that were needed, in words. */
function relaxedSearch(item: Item, filters: FilterRow[], market: Market): { query: SearchBody; listings: NonNullable<PriceCheck['listings']>; relaxed: string[] } {
  const relaxed: string[] = []
  let anyBase = false
  let query = queryOf(item, filters)
  let listings = listingsOf(market, query)
  const search = () => { query = queryOf(item, filters, anyBase); listings = listingsOf(market, query) }
  const lowerTo = (share: number) => {
    if (!filters.some(f => f.selected && f.value != null && f.value > 0)) return
    for (const f of filters) if (f.selected && f.value != null && f.value > 0) f.min = minOf(f.value, share)
    relaxed.push(`minimums ${Math.round(share * 100)} %`)
    search()
  }
  const [first, ...rest] = config.relaxShares ?? []
  if (!listings.total && item.category && (item.rarity === 'rare' || item.rarity === 'magic')) {
    anyBase = true
    relaxed.push(`any ${item.class ?? 'base'} base`)
    search()
  }
  if (!listings.total && first) lowerTo(first)
  for (let sel = filters.filter(f => f.selected); !listings.total && sel.length > 2; sel = filters.filter(f => f.selected)) {
    const drop = sel.reduce((a, b) => (b.utility < a.utility || (b.utility === a.utility && (b.tier ?? 0) > (a.tier ?? 0)) ? b : a))
    drop.selected = false
    if (drop.value != null && drop.value > 0) drop.min = minOf(drop.value)
    relaxed.push(`left out ${drop.text}`)
    search()
  }
  for (const share of rest) if (!listings.total) lowerTo(share)
  return { query, listings, relaxed }
}

function historyOf(market: Market, key: string): PriceCheck['history'] {
  const points = market.history.series(key, config.historyHours ?? 168)
  return points.length >= 2 ? { label: historyLabel(key), points } : undefined
}

export function clusterSummary(item: Item): ClusterSummary | null {
  if (item.category !== 'jewel.cluster') return null
  const size: ClusterSummary['size'] = item.baseType.startsWith('Large') ? 'Large'
    : item.baseType.startsWith('Medium') ? 'Medium' : 'Small'
  const enchantLines = (item.enchants ?? []).flatMap(e => e.lines.map(l => l.text))
  const passivesMatch = enchantLines.map(l => /Adds (\d+) Passive Skills/i.exec(l)).find(Boolean)
  const passives = passivesMatch ? Number(passivesMatch[1]) : 0
  const enchant = enchantLines.find(l => /Added Small Passive Skills grant:/i.test(l))?.replace(/^Added Small Passive Skills grant:\s*/i, '') ?? ''
  const notables = (item.mods ?? [])
    .flatMap(m => m.lines.map(l => /1 Added Passive Skill is (.+)/i.exec(l.text)?.[1]))
    .filter((x): x is string => !!x)
  const ilvlTier = item.ilvl >= 84 ? 'ilvl 84+ (top tier)' : item.ilvl >= 75 ? 'ilvl 75+' : item.ilvl >= 68 ? 'ilvl 68+' : `ilvl ${item.ilvl}`
  return { size, passives, notables, enchant, ilvlTier }
}
