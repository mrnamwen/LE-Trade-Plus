import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Rng } from '../src/domain/rng.ts'
import { beastDb, beastPriceChaos, BEAST_ORB_BASE, BEAST_ORB_NAME, generateBeast } from '../src/domain/beasts.ts'
import { generateMap, valdoDb } from '../src/domain/maps.ts'
import { applySpecials } from '../src/domain/specials.ts'
import { toGiveSpec } from '../src/domain/item-spec.ts'
import { fromGameItem } from '../src/domain/game-item.ts'
import { parseItemText } from '../src/domain/clipboard-parser.ts'
import { priceCheck } from '../src/domain/price-check.ts'
import { itemJson } from '../src/api/item-json.ts'
import { compileSearch, matchesOffer, itemCategoryOptions, LEAGUE } from '../src/api/trade.ts'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { phaseTable } from '../src/domain/data.ts'
import type { Offer } from '../src/domain/types.ts'

describe('0.6.5 beasts, valdo hardening, and localized clipboard', () => {
  it('loads 51 red beasts from beasts.json and round-trips through spec, game item, itemJson, search, and priceCheck', () => {
    assert.ok(beastDb.beasts.length >= 50, `expected >=50 red beasts, got ${beastDb.beasts.length}`)
    assert.ok(itemCategoryOptions.some(o => o.id === 'monster.beast'), 'trade category options must include monster.beast')

    const rng = new Rng(2026)
    const phase = phaseTable.phases[phaseTable.phases.length - 1]
    const beast = generateBeast(rng, phase)!
    assert.ok(beast.beast)
    assert.equal(beast.category, 'monster.beast')
    assert.equal(beast.baseType, BEAST_ORB_NAME)
    assert.ok(beastPriceChaos(beast.beast!, phase.leagueDay) >= 1)

    const spec = toGiveSpec(beast)
    assert.equal(spec.base, BEAST_ORB_BASE)
    assert.ok(spec.beast && spec.beast.varietyHash > 0)

    const round = fromGameItem({
      base: BEAST_ORB_BASE,
      baseName: BEAST_ORB_NAME,
      name: beast.name,
      rarity: 'rare',
      ilvl: beast.ilvl,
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
      mods: [],
      beast: {
        capturableRow: beast.beast!.capturableRow,
        varietyRow: beast.beast!.varietyRow,
        varietyHash: beast.beast!.varietyHash,
        name: beast.name,
        level: beast.ilvl,
        red: true,
      },
    }, 'beast-rt')
    assert.equal(round.category, 'monster.beast')
    assert.equal(round.beast?.name, beast.name)
    assert.equal(round.beast?.varietyHash, beast.beast!.varietyHash)

    const json = itemJson(beast, LEAGUE)
    assert.ok((json.properties as { name: string }[]).some(p => p.name === 'Family'))
    assert.ok((json.properties as { name: string }[]).some(p => p.name === 'Monster Level'))

    const fakeOffer: Offer = {
      id: 'off-beast',
      item: beast,
      price: { amount: 50, currency: 'chaos' },
      priceChaos: 50,
      fairValueChaos: 50,
      seller: null,
      indexedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    }
    const db = new DatabaseSync(':memory:')
    const market = new Market(db, new SimulatedInventory(db), new RateSource(), 1, { persist: false })
    const qByName = compileSearch(market, { query: { type: beast.name, status: { option: 'any' } } })
    assert.ok(matchesOffer(fakeOffer, qByName), `search by beast name "${beast.name}" must match`)
    const qByCat = compileSearch(market, { query: { filters: { type_filters: { filters: { category: { option: 'monster.beast' } } } }, status: { option: 'any' } } })
    assert.ok(matchesOffer(fakeOffer, qByCat), 'search by category monster.beast must match')
    const pc = priceCheck([
      'Item Class: Captured Beasts',
      'Rarity: Rare',
      beast.name,
      BEAST_ORB_NAME,
      '--------',
      `Family: ${beast.beast!.family}`,
      `Group: ${beast.beast!.group}`,
      `Item Level: ${beast.ilvl}`,
    ].join('\n'), market)
    assert.equal(pc.kind, 'item')
    assert.equal(pc.title, beast.name)
    assert.ok(pc.fairValueChaos != null && pc.fairValueChaos >= 1)
  })

  it('hardens Valdo Maps (tier 0, readable text, non-null area, no applySpecials mutation)', () => {
    assert.ok(valdoDb.mods.every(m => (m.text ?? '').length > 0), 'every valdo.json mod must have readable text')
    const rng = new Rng(777)
    const phase = phaseTable.phases[phaseTable.phases.length - 1]
    let checked = 0
    for (let i = 0; i < 800 && checked < 15; i++) {
      const m = generateMap(rng, phase)
      if (!m?.map?.valdo) continue
      checked++
      assert.ok(m.map.valdo.areaId && m.map.valdo.areaHash && m.map.valdo.areaHash > 0, 'Valdo Map must always carry a valid areaId and areaHash')
      const supporterMods = (m.mods ?? []).filter(x => x.id.startsWith('MapSupporter'))
      assert.ok(supporterMods.length >= 1)
      for (const sm of supporterMods) {
        assert.equal(sm.tier, 0, 'MapSupporter mods must not emit bogus P1 tier')
        assert.ok(sm.lines[0]?.text.length > 0)
      }
      applySpecials(rng, m)
      assert.equal(m.special, undefined, 'applySpecials must never mutate maps')
    }
    assert.ok(checked >= 10, `expected >=10 Valdo Maps generated, got ${checked}`)
  })

  it('parses Russian and Simplified Chinese clipboard headers', () => {
    const ru = parseItemText([
      'Класс предмета: Ботинки',
      'Редкость: Редкий',
      'Вихрь Ветра',
      'Two-Toned Boots',
      '--------',
      'Качество: +20%',
      'Уровень предмета: 85',
      '--------',
      'Осквернено',
    ].join('\n'))
    assert.ok(ru)
    assert.equal(ru!.rarity, 'Rare')
    assert.equal(ru!.ilvl, 85)
    assert.equal(ru!.quality, 20)
    assert.equal(ru!.corrupted, true)

    const zh = parseItemText([
      '物品类: 鞋子',
      '稀 有 度: 稀有',
      '风暴之翼',
      'Two-Toned Boots',
      '--------',
      '品质: +20%',
      '物品等级: 86',
      '--------',
      '已腐化',
    ].join('\n'))
    assert.ok(zh)
    assert.equal(zh!.rarity, 'Rare')
    assert.equal(zh!.ilvl, 86)
    assert.equal(zh!.quality, 20)
    assert.equal(zh!.corrupted, true)
  })
})
