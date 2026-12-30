import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { ascendancyNotables, catalogUniques } from '../src/domain/catalog.ts'
import { fromGameItem } from '../src/domain/game-item.ts'
import { findBase, matchMods, parseItemText, toGameItem } from '../src/domain/clipboard-parser.ts'
import { rollUnique } from '../src/domain/generator.ts'
import { toGiveSpec } from '../src/domain/item-spec.ts'
import { itemJson } from '../src/api/item-json.ts'
import { autoPriceNotes } from '../src/api/le.ts'
import { miscEntry, miscItem, miscPrice } from '../src/domain/misc.ts'
import { Market } from '../src/domain/market.ts'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { RateSource } from '../src/domain/rates.ts'
import { phaseTable } from '../src/domain/data.ts'
import { fairValueChaos } from '../src/domain/valuation.ts'
import { playerMinutes } from '../src/domain/agents/buyers.ts'
import { Rng } from '../src/domain/rng.ts'

test('Rathpith Globe has Foulborn mods and Market unique stock rolls Foulborn copies', () => {
  const rathpith = catalogUniques.find(u => u.name === 'Rathpith Globe')
  assert.ok(rathpith, 'Rathpith Globe missing from catalogUniques')
  assert.ok((rathpith.foulborn?.length ?? 0) >= 2, `Rathpith Globe expected >=2 foulborn mods, got ${rathpith.foulborn?.length ?? 0}`)

  const week1 = phaseTable.phases.find(p => p.id === 'week1') ?? phaseTable.phases[0]
  const rolled = rollUnique(new Rng(123), rathpith, week1, true)
  assert.equal(rolled.name, 'Foulborn Rathpith Globe')
  assert.equal(rolled.foulborn, true)

  // Verify initial unique stock generation rolls Foulborn uniques (foulbornChance > 0).
  const db = new DatabaseSync(':memory:')
  const market = new Market(db, new SimulatedInventory(db), new RateSource(), 42, { persist: false })
  market.setPhase(week1.id)
  market.fillStock(Date.now())
  const foulbornCount = [...market.offers.values()].filter(o => o.item.rarity === 'unique' && o.item.foulborn).length
  assert.ok(foulbornCount > 0, 'expected initial market unique stock to contain Foulborn uniques')
})

test('fromGameItem resolves Forbidden Flesh notable variant for autopricing', () => {
  const notable = ascendancyNotables.find(n => n.name === "Ngamahu, Flame's Advance")
  assert.ok(notable, "Ngamahu, Flame's Advance not found in ascendancyNotables")
  const item = fromGameItem({
    base: 'Metadata/Items/Jewels/JewelInt',
    baseName: 'Cobalt Jewel',
    name: 'Forbidden Flesh',
    rarity: 'unique',
    ilvl: 85,
    quality: 0,
    identified: true,
    corrupted: false,
    mirrored: false,
    split: false,
    synthesised: false,
    fractured: 0,
    stack: 1,
    influences: [],
    sockets: [],
    mods: [{ id: 'PuzzlePieceGreatTangleUnique__1', section: 'explicit', values: [notable.hash] }],
  }, 'forbidden-test')
  assert.equal(item.variant, "Ngamahu, Flame's Advance")
  const phase = phaseTable.phases.find(p => p.leagueDay >= 10) ?? phaseTable.phases[0]
  const chaos = fairValueChaos(item, phase)
  assert.ok(chaos > 500, `expected expensive Forbidden Flesh price > 500c, got ${chaos}c`)
})

test('fromGameItem and autoPriceNotes handle skill/support gems without throwing', () => {
  const gemGameItem = {
    base: 'Metadata/Items/Gems/SkillGemFireball',
    baseName: 'Fireball',
    name: 'Fireball',
    rarity: 'normal' as const,
    ilvl: 1,
    quality: 20,
    gemLevel: 21,
    identified: true,
    corrupted: true,
    mirrored: false,
    split: false,
    synthesised: false,
    fractured: 0,
    stack: 1,
    influences: [],
    sockets: [],
    mods: [],
  }
  const gem = fromGameItem(gemGameItem, 'gem-test')
  assert.equal(gem.rarity, 'gem')
  assert.equal(gem.gem?.level, 21)
  assert.equal(gem.quality, 20)
  assert.equal(gem.corrupted, true)
  const notes = autoPriceNotes(
    { fairValue: () => 400, toChaos: p => (p.currency === 'divine' ? 200 : p.currency === 'mirror' ? 100000 : 1) },
    [{ itemId: 7, item: gemGameItem }],
  )
  assert.equal(notes['7'], '~price 2 divine')
})

test('itemJson returns base-specific icons for multi-base unique jewels', () => {
  const cf = catalogUniques.filter(u => u.name === 'Combat Focus')
  assert.equal(cf.length, 3)
  const cfIcons = new Map(cf.map(u => [u.base, itemJson(rollUnique(new Rng(1), u, phaseTable.phases[0]), 'LE').icon]))
  assert.match(cfIcons.get('Viridian Jewel') ?? '', /ElementalHitLightening\.png$/)
  assert.match(cfIcons.get('Cobalt Jewel') ?? '', /ElementalHitFire\.png$/)
  assert.match(cfIcons.get('Crimson Jewel') ?? '', /ElementalHitCold\.png$/)

  const gs = catalogUniques.filter(u => u.name === 'Grand Spectrum')
  assert.equal(gs.length, 3)
  const gsIcons = new Map(gs.map(u => [u.base, itemJson(rollUnique(new Rng(1), u, phaseTable.phases[0]), 'LE').icon]))
  assert.match(gsIcons.get('Viridian Jewel') ?? '', /GrandSpectrum3_Green\.png$/)
  assert.match(gsIcons.get('Cobalt Jewel') ?? '', /GrandSpectrum3_Blue\.png$/)
  assert.match(gsIcons.get('Crimson Jewel') ?? '', /GrandSpectrum3_Red\.png$/)
})

test('Expedition Logbook Day-1 and low-ilvl pricing and SanctumSpecialRelic2/3 lookup', () => {
  const logbookEntry = miscEntry('Metadata/Items/Expedition/ExpeditionLogbook')
  assert.ok(logbookEntry, 'Expedition Logbook entry missing')
  const day0 = miscPrice(miscItem(logbookEntry, 'lb-83', 83), 0)!
  const day0Low = miscPrice(miscItem(logbookEntry, 'lb-70', 70), 0)!
  const day0Mid = miscPrice(miscItem(logbookEntry, 'lb-78', 78), 0)!
  assert.ok(day0 >= 10 && day0 <= 25, `expected Day-0 logbook ~15c, got ${day0}c`)
  assert.ok(day0Low < day0Mid && day0Mid < day0, `expected ilvl scaling low (${day0Low}) < mid (${day0Mid}) < high (${day0})`)

  assert.ok(miscEntry('Metadata/Items/Relics/SanctumSpecialRelic2'), 'SanctumSpecialRelic2 missing from misc.json')
  assert.ok(miscEntry('Metadata/Items/Relics/SanctumSpecialRelic3'), 'SanctumSpecialRelic3 missing from misc.json')
})

test('all 9 Demigod uniques work in fromGameItem, toGiveSpec, autoPriceNotes, and clipboard findBase', () => {
  const demigods = catalogUniques.filter(u => u.name.startsWith("Demigod's "))
  assert.equal(demigods.length, 9, `expected 9 Demigod uniques, got ${demigods.length}`)
  const phase = phaseTable.phases.find(p => p.id === 'week1') ?? phaseTable.phases[0]
  for (const u of demigods) {
    const rolled = rollUnique(new Rng(7), u, phase)
    const g = {
      base: u.baseId, baseName: u.base, name: u.name, rarity: 'unique' as const,
      ilvl: 84, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
      synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [],
      mods: [
        ...(rolled.implicits ?? []).map(m => ({ id: m.id, section: 'implicit' as const, values: m.values })),
        ...(rolled.mods ?? []).map(m => ({ id: m.id, section: 'explicit' as const, values: m.values })),
      ],
    }
    const item = fromGameItem(g, `demi-${u.name}`)
    assert.equal(item.name, u.name)
    assert.equal(item.baseType, u.base)
    assert.equal(item.category, u.category)
    assert.equal(toGiveSpec(item).base, u.baseId)
    const notes = autoPriceNotes(
      { fairValue: it => fairValueChaos(it, phase), toChaos: p => (p.currency === 'divine' ? 200 : p.currency === 'mirror' ? 100000 : 1) },
      [{ itemId: 1, item: g }],
    )
    assert.match(notes[1], /^~price [1-9]\d* (divine|mirror)$/, u.name)
    const clip = parseItemText(`Rarity: Unique\n${u.name}\n${u.base}\n--------\nItem Level: 84`)
    const found = findBase(clip)
    assert.equal(found?.id, u.baseId, `findBase failed for ${u.name} (${u.base})`)
  }
})

test('Demigod\'s Immortality and other native Words.dat unique name mismatches normalize and sell', () => {
  const phase = phaseTable.phases.find(p => p.id === 'week1') ?? phaseTable.phases[0]
  const rates = new RateSource()
  rates.setDay(phase.leagueDay)
  const g = {
    base: 'Metadata/Items/Armours/Helmets/HelmetDemigods1',
    baseName: 'Golden Visage',
    name: "Demigod's Immortality ",
    rarity: 'unique' as const,
    ilvl: 84, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
    synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [],
    mods: [
      { id: 'AllResistancesImplictHelmetDemigods1', section: 'implicit' as const, values: [15] },
      { id: 'AllAttributesUnique__19', section: 'explicit' as const, values: [25] },
      { id: 'ActorSizeUnique__3', section: 'explicit' as const, values: [20] },
    ],
  }
  const item = fromGameItem(g, 'demi-immortality')
  assert.equal(item.name, "Demigod's Immortality")
  assert.equal(item.baseType, 'Golden Visage')
  assert.equal(item.category, 'armour.helmet')
  assert.equal(toGiveSpec(item).base, 'Metadata/Items/Armours/Helmets/HelmetDemigods1')

  const fair = fairValueChaos(item, phase)
  assert.ok(fair > rates.chaosPer('mirror'), `expected fairValueChaos > 1 mirror, got ${fair}`)
  const notes = autoPriceNotes(
    { fairValue: it => fairValueChaos(it, phase), toChaos: p => p.amount * rates.chaosPer(p.currency) },
    [{ itemId: 1, item: g }],
  )
  assert.match(notes[1], /^~price [1-9]\d* (divine|mirror)$/)
  const [, amtStr, cur] = notes[1].split(' ')
  const ask = Number(amtStr) * rates.chaosPer(cur)
  assert.ok(Number.isFinite(playerMinutes(item, ask, fair, phase)), 'expected finite sell wait for Demigod\'s Immortality')

  const db = new DatabaseSync(':memory:')
  const market = new Market(db, new SimulatedInventory(db), rates, 99, { persist: false })
  market.setPhase(phase.id)
  const sync = market.syncMerchantTab({
    account: 'Kuddel', league: 'Standard', character: 'Kuddel',
    items: [{
      itemId: 42, tab: 0, x: 0, y: 0, note: '~price 2 mirror',
      price: { amount: 2, currency: 'mirror' },
      item: g,
    }],
  })
  assert.equal(sync.listed, 1, `expected listed=1, skipped=${sync.skipped.join('; ')}`)
  assert.equal(sync.skipped.length, 0)
  const offer = market.offers.get('game:Kuddel@Standard:42')
  assert.ok(offer, 'expected Demigod\'s Immortality offer in market')
  assert.equal(offer.item.name, "Demigod's Immortality")
  assert.ok(offer.sellAt !== undefined, 'expected offer.sellAt to be scheduled')

  const clip = parseItemText("Rarity: Unique\nDemigod's Immortality \nGolden Visage\n--------\nItem Level: 84\n--------\n+15% to all Elemental Resistances (implicit)\n--------\n+25 to all Attributes\n20% increased Character Size")
  assert.ok(clip)
  const clipBase = findBase(clip)
  assert.equal(clipBase?.id, 'Metadata/Items/Armours/Helmets/HelmetDemigods1')
  const matched = matchMods(clip, clipBase)
  const clipGameItem = toGameItem(clip, clipBase, matched)
  assert.ok(clipGameItem)
  assert.equal(fromGameItem(clipGameItem, 'clip-immortality').name, "Demigod's Immortality")

  const nativeMismatches: [string, string][] = [
    ['Jack, The Axe', 'Jack, the Axe'],
    ['Tasalio\u2019s Sign', "Tasalio's Sign"],
    ['Replica Tasalio\u2019s Sign', "Replica Tasalio's Sign"],
    ['Ngamahu\u2019s Sign', "Ngamahu's Sign"],
    ['Veruso\u2019s Battering Rams', "Veruso's Battering Rams"],
    ['Emperor\u2019s Vigilance', "Emperor's Vigilance"],
    ['Witchhunter\u2019s Judgment', "Witchhunter's Judgment"],
    ['Mercenary\u2019s Lot', "Mercenary's Lot"],
    ['Leadership\u2019s Price', "Leadership's Price"],
  ]
  for (const [nativeName, canonicalName] of nativeMismatches) {
    const u = catalogUniques.find(x => x.name === canonicalName)
    assert.ok(u, `missing catalog unique ${canonicalName}`)
    const it = fromGameItem({
      base: u.baseId, baseName: u.base, name: nativeName, rarity: 'unique',
      ilvl: 84, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
      synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [], mods: [],
    }, `norm-${canonicalName}`)
    assert.equal(it.name, canonicalName, `expected ${nativeName} -> ${canonicalName}`)
    assert.equal(toGiveSpec(it).base, u.baseId)
    assert.ok(fairValueChaos(it, phase) > 0)
  }
})

test('duplicate-name bases and uniques resolve in fromGameItem', () => {
  const cases = [
    { base: 'Metadata/Items/Rings/Ring13', baseName: 'Two-Stone Ring', name: 'Call of the Brotherhood', rarity: 'unique' as const },
    { base: 'Metadata/Items/Rings/Ring14', baseName: 'Two-Stone Ring', name: "Berek's Pass", rarity: 'unique' as const },
    { base: 'Metadata/Items/Quivers/QuiverNew3', baseName: 'Sharktooth Arrow Quiver', name: "Hyrri's Bite", rarity: 'unique' as const },
    { base: 'Metadata/Items/Rings/Ring13', baseName: 'Two-Stone Ring', name: 'Doom Loop', rarity: 'rare' as const },
    { base: 'Metadata/Items/Armours/Boots/BootsAtlas2', baseName: 'Two-Toned Boots', name: 'Gale Tread', rarity: 'rare' as const },
  ]
  for (const c of cases) {
    const item = fromGameItem({
      base: c.base, baseName: c.baseName, name: c.name, rarity: c.rarity,
      ilvl: 84, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
      synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [], mods: [],
    }, `dup-${c.name}`)
    assert.equal(item.baseType, c.baseName)
    assert.equal(item.rarity, c.rarity)
  }
})
