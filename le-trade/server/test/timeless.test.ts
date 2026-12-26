import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Rng } from '../src/domain/rng.ts'
import { timelessByName, timelessValue } from '../src/domain/timeless.ts'
import { catalogMods, computeStats, renderMod } from '../src/domain/catalog.ts'
import { search } from '../src/api/trade.ts'
import { Market } from '../src/domain/market.ts'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { RateSource } from '../src/domain/rates.ts'
import type { Item } from '../src/domain/types.ts'

const jewel = (name: string, seed: number, conqueror = 1) => ({ name, mods: [{ id: 'UniqueJewelAlternateTreeInRadius', values: [timelessByName.get(name)!.version, seed, conqueror, 1500] }] })

test('a random timeless seed is worth a typical copy; a seed builds want is worth many', () => {
  const j = timelessByName.get('Lethal Pride')!, rng = new Rng(9), f: number[] = []
  for (let i = 0; i < 60; i++) f.push(timelessValue(jewel(j.name, rng.int(j.minSeed, j.maxSeed)))!.seedFactor)
  f.sort((a, b) => a - b)
  assert.equal(f[30], 1)
  // Elegant Hubris 14140 (stored 707) with Caspiro: a top seed for the scraped builds.
  assert.ok(timelessValue(jewel('Elegant Hubris', 707, 2))!.seedFactor > 10)
})

test('Militant Faith sells by its conqueror: every seed is the same', () => {
  const a = timelessValue(jewel('Militant Faith', 2001))!, b = timelessValue(jewel('Militant Faith', 9999))!
  assert.equal(a.seedFactor, 1)
  assert.equal(a.factor, b.factor)
})

test('timeless jewels index conqueror and displayed seed as searchable trade stats', () => {
  const cases: { name: string; modId: string; version: number; seed: number; keystone: number; statId: string; expected: number }[] = [
    { name: 'Glorious Vanity', modId: 'UniqueJewelAlternateTreeInRadiusVaal', version: 1, seed: 3456, keystone: 2, statId: 'explicit.pseudo_timeless_jewel_ahuana', expected: 3456 },
    { name: 'Lethal Pride', modId: 'UniqueJewelAlternateTreeInRadiusKarui', version: 2, seed: 12345, keystone: 1, statId: 'explicit.pseudo_timeless_jewel_kaom', expected: 12345 },
    { name: 'Brutal Restraint', modId: 'UniqueJewelAlternateTreeInRadiusMaraketh', version: 3, seed: 2345, keystone: 1, statId: 'explicit.pseudo_timeless_jewel_balbala', expected: 2345 },
    { name: 'Militant Faith', modId: 'UniqueJewelAlternateTreeInRadiusTemplar', version: 4, seed: 4567, keystone: 2, statId: 'explicit.pseudo_timeless_jewel_dominus', expected: 4567 },
    // Eternal Empire displays seed * 20 (times_twenty handler).
    { name: 'Elegant Hubris', modId: 'UniqueJewelAlternateTreeInRadiusEternal', version: 5, seed: 707, keystone: 1, statId: 'explicit.pseudo_timeless_jewel_cadiro', expected: 14140 },
  ]
  const db = new DatabaseSync(':memory:')
  const market = new Market(db, new SimulatedInventory(db), new RateSource(), 1, { persist: false })
  for (const c of cases) {
    const def = catalogMods.get(c.modId)!
    assert.ok(def, `${c.modId} missing from catalogMods`)
    const values = def.stats.map(s => {
      if (s.id === 'local_unique_jewel_alternate_tree_version') return c.version
      if (s.id === 'local_unique_jewel_alternate_tree_seed') return c.seed
      if (s.id === 'local_unique_jewel_alternate_tree_keystone') return c.keystone
      if (s.id === 'local_unique_jewel_alternate_tree_internal_revision') return 1
      return s.min
    })
    const lines = renderMod(def, values)
    const item: Item = {
      id: `tl-${c.name}`, name: c.name, baseType: 'Timeless Jewel', slot: 'unique', rarity: 'unique',
      category: 'jewel', ilvl: 84, w: 1, h: 1, meta: false,
      implicits: [], mods: [{ id: def.id, name: '', kind: 'prefix', tier: 0, level: def.level, values, lines }],
    }
    item.stats = computeStats(item)
    assert.equal(item.stats[c.statId], c.expected, `${c.name}: expected ${c.statId}=${c.expected}, got ${item.stats[c.statId]}`)
    const offerId = `offer-${c.name}`
    market.offers.set(offerId, {
      id: offerId, item, price: { amount: 1, currency: 'divine' }, priceChaos: 100, fairValueChaos: 100,
      indexedAt: Date.now(), expiresAt: Date.now() + 86_400_000, status: 'online', merchant: { account: 'a', character: 'c' },
    } as any)
    const hits = search(market, { query: { status: { option: 'any' }, stats: [{ type: 'and', filters: [{ id: c.statId, value: { min: c.expected, max: c.expected } }] }] } })
    assert.ok(hits.includes(offerId), `${c.name}: search did not match ${c.statId}=${c.expected}`)
  }
})
