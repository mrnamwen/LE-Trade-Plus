import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Rng } from '../src/domain/rng.ts'
import { generateMap, mapPrice, valdoDb } from '../src/domain/maps.ts'
import { generateMercenaryWarrant, mercenaryPriceChaos, mercDb } from '../src/domain/mercenary.ts'
import { generateIdol, idolDb, idolFairValueChaos, idolsMarketEnabled } from '../src/domain/idols.ts'
import { toGiveSpec } from '../src/domain/item-spec.ts'
import { fromGameItem } from '../src/domain/game-item.ts'
import { timelessSummary } from '../src/domain/timeless.ts'
import { clusterSummary, priceCheck } from '../src/domain/price-check.ts'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { phaseTable } from '../src/domain/data.ts'
import type { Item } from '../src/domain/types.ts'

describe('3.29 tradeables', () => {
  it('loads real Valdo, Mercenary, and Idol data extracted from LocalExile DBs', () => {
    assert.ok(valdoDb.outcomes.length >= 600)
    assert.ok(valdoDb.mods.length >= 100)
    assert.ok(valdoDb.mods.some(m => m.isVoid && m.id === 'MapSupporterVoidOnDeath'), 'valdo.json must include MapSupporterVoidOnDeath')
    assert.ok(mercDb.builds.length >= 50)
    assert.equal(idolDb.bases.length, 6)
    assert.ok(idolDb.mods.length >= 400)
  })

  it('generates, prices, serializes, and price-checks Valdo Maps with Void warning', () => {
    const rng = new Rng(1234)
    const phase = phaseTable.phases[phaseTable.phases.length - 1]
    let foundValdo: Item | null = null
    let foundVoid = false
    for (let i = 0; i < 600; i++) {
      const m = generateMap(rng, phase)
      if (m?.map?.valdo) {
        if (!foundValdo) foundValdo = m
        if (m.map.valdo.isVoid) foundVoid = true
      }
      if (foundValdo && foundVoid) break
    }
    assert.ok(foundValdo, 'should generate a Valdo Map with real valdo metadata')
    assert.ok(foundVoid, 'should roll at least one Void Valdo Map (MapSupporterVoidOnDeath, ~25%)')
    assert.ok(foundValdo!.map!.valdo!.rewardName.length > 0)
    const normalPrice = mapPrice({ ...foundValdo!, map: { ...foundValdo!.map!, valdo: { ...foundValdo!.map!.valdo!, isVoid: false } } }, () => 1000)
    const voidPrice = mapPrice({ ...foundValdo!, map: { ...foundValdo!.map!, valdo: { ...foundValdo!.map!.valdo!, isVoid: true } } }, () => 1000)
    assert.ok(voidPrice < normalPrice, 'void Valdo maps must be discounted relative to non-void')
    const spec = toGiveSpec(foundValdo!)
    assert.ok(spec.valdo?.reward)

    const roundValdo = fromGameItem({
      base: 'Metadata/Items/Maps/MapKeyReliquary', baseName: 'Valdo Map', name: 'Oblivion Vault',
      rarity: 'rare', ilvl: 84, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
      synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [],
      mods: [{ id: 'MapSupporterVoidOnDeath', section: 'explicit', values: [] }],
      valdo: { reward: 'Mageblood', foil: 2, area: 'MapWorldsStrand' },
    }, 'valdo-rt')
    assert.equal(roundValdo.map?.tier, 17)
    assert.equal(roundValdo.map?.valdo?.rewardName, 'Mageblood')
    assert.equal(roundValdo.map?.valdo?.foil, 2)
    assert.equal(roundValdo.map?.valdo?.isVoid, true)
    assert.equal(roundValdo.map?.reward?.name, 'Mageblood')

    const db = new DatabaseSync(':memory:')
    const market = new Market(db, new SimulatedInventory(db), new RateSource(), 1, { persist: false })
    const pc = priceCheck([
      'Item Class: Maps',
      'Rarity: Rare',
      'Oblivion Vault',
      'Valdo Map',
      '--------',
      'Map Tier: 17',
      '--------',
      'Item Level: 84',
      '--------',
      'Reward: Foil Mageblood',
      'Players who Die in area are sent to the Void',
    ].join('\n'), market)
    assert.equal(pc.kind, 'map')
    assert.ok(pc.warnings.some(w => w.level === 'deadly' && /void/i.test(w.label)))
    assert.ok(pc.message?.includes('Mageblood'))
  })

  it('generates, prices, and round-trips Mercenary Warrants', () => {
    assert.ok(mercDb.builds.every(b => b.hash16 > 0 && b.skills.length > 0), 'mercenary.json must exclude unfinished builds with no skills')
    const rng = new Rng(5678)
    for (let i = 0; i < 100; i++) {
      const w = generateMercenaryWarrant(rng)!
      assert.ok(w.mercenary)
      assert.ok(w.mercenary!.buildHash > 0)
      assert.ok((w.mercenary!.flavourHash ?? 0) > 0)
      assert.ok(w.mercenary!.skills.length > 0)
      assert.ok((w.mercenary!.skillHashes?.length ?? 0) > 0)
      const spec = toGiveSpec(w)
      assert.equal(spec.base, 'Metadata/Items/MapFragments/MercenaryWarrant')
      assert.ok(spec.mercenary!.buildHash > 0)
      assert.equal(typeof spec.mercenary!.seed, 'number')
    }
    const w = generateMercenaryWarrant(rng)!
    const price = mercenaryPriceChaos(w.mercenary!)
    assert.ok(price >= 5)
    const round = fromGameItem({
      base: 'Metadata/Items/MapFragments/MercenaryWarrant', baseName: 'Mercenary Warrant', name: w.name,
      rarity: 'rare', ilvl: w.ilvl, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
      synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [], mods: [],
      mercenary: {
        buildHash: w.mercenary!.buildHash, buildName: w.mercenary!.buildName, className: w.mercenary!.className,
        level: w.mercenary!.level, infamous: w.mercenary!.infamous,
        firstNameHash: 3123456789, secondNameHash: 2987654321, flavourHash: w.mercenary!.flavourHash,
        skills: w.mercenary!.skills, skillHashes: w.mercenary!.skillHashes,
      },
    }, 'merc-rt')
    assert.equal(round.category, 'mercenary')
    assert.equal(round.mercenary?.firstNameHash, 3123456789)
    assert.equal(round.mercenary?.secondNameHash, 2987654321)
    assert.equal(round.mercenary?.flavourHash, w.mercenary!.flavourHash)
    const roundSpec = toGiveSpec(round)
    assert.equal(roundSpec.mercenary?.firstNameHash, 3123456789)
    assert.equal(roundSpec.mercenary?.secondNameHash, 2987654321)
    assert.equal(roundSpec.mercenary?.flavourHash, w.mercenary!.flavourHash)
    assert.deepEqual(roundSpec.mercenary?.skillHashes, w.mercenary!.skillHashes)
  })

  it('gates Atlas Idols market generation via LE_IDOLS while always parsing/pricing player Idols', () => {
    const prev = process.env.LE_IDOLS
    try {
      delete process.env.LE_IDOLS
      assert.equal(idolsMarketEnabled(), false)
      process.env.LE_IDOLS = '1'
      assert.equal(idolsMarketEnabled(), true)

      const rng = new Rng(9999)
      const idol = generateIdol(rng)!
      assert.equal(idol.category, 'idol')
      const pre = (idol.mods ?? []).filter(m => m.kind === 'prefix').length
      const suf = (idol.mods ?? []).filter(m => m.kind === 'suffix').length
      assert.ok(pre <= 2 && suf <= 2, 'must obey jewel 2P/2S affix caps')
      assert.ok(idolFairValueChaos(idol) >= 2)
      const spec = toGiveSpec(idol)
      assert.ok(spec.base.startsWith('Metadata/Items/Relics/AtlasRelic'))
    } finally {
      if (prev === undefined) delete process.env.LE_IDOLS
      else process.env.LE_IDOLS = prev
    }
  })

  it('produces Timeless Jewel and Cluster Jewel summaries', () => {
    const ts = timelessSummary({
      name: 'Lethal Pride',
      mods: [{ id: 'UniqueJewelAlternateTreeInRadius2', values: [2, 12345, 0, 1500] }],
    })
    assert.ok(ts, 'should return summary for Lethal Pride')
    assert.equal(ts!.seed, 12345)
    assert.ok(ts!.keystone.length > 0)
    assert.ok(ts!.highlights.length >= 1)

    const cs = clusterSummary({
      id: 'c1', name: 'Test Cluster', baseType: 'Large Cluster Jewel', slot: 'jewel', category: 'jewel.cluster',
      rarity: 'rare', ilvl: 84, w: 1, h: 1, meta: false,
      enchants: [{ id: 'e1', name: '', kind: 'implicit', tier: 0, level: 1, values: [], lines: [{ text: 'Adds 8 Passive Skills' }, { text: 'Added Small Passive Skills grant: 12% increased Attack Damage' }] }],
      mods: [{ id: 'm1', name: '', kind: 'prefix', tier: 1, level: 68, values: [], lines: [{ text: '1 Added Passive Skill is Feed the Fury' }] }],
    })
    assert.ok(cs)
    assert.equal(cs!.size, 'Large')
    assert.equal(cs!.passives, 8)
    assert.deepEqual(cs!.notables, ['Feed the Fury'])
    assert.ok(cs!.ilvlTier.includes('84+'))
  })
})
