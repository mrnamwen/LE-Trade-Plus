import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { baseByName } from '../src/domain/catalog.ts'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { EventBus } from '../src/domain/event-bus.ts'
import { CraftOrders, craftOptionsForItem, quoteCraftOrder, synthesizeCraftResult, validateAndResolveTargets } from '../src/domain/craft-orders.ts'
import type { Item } from '../src/domain/types.ts'

function setup() {
  const db = new DatabaseSync(':memory:')
  const bridge = new SimulatedInventory(db)
  const rates = new RateSource()
  const market = new Market(db, bridge, rates, 42, { persist: false })
  const bus = new EventBus()
  const orders = new CraftOrders(db, market, bus)
  const base = baseByName.get('Titan Greaves')!
  const item: Item = {
    id: 'test-greaves',
    name: base.name,
    baseType: base.name,
    slot: 'boots',
    rarity: 'rare',
    category: base.category,
    class: base.class,
    ilvl: 84,
    w: 2,
    h: 2,
    meta: false,
    icon: base.icon,
    influences: { shaper: true },
    mods: [],
  }
  return { db, market, bus, orders, item }
}

describe('CraftOrders', () => {
  it('lists valid mod pool options and enforces prefix/suffix + fractured caps', () => {
    const { item } = setup()
    const opts = craftOptionsForItem(item)
    assert.ok(opts.options.length > 10, 'should have craftable affixes')
    assert.equal(opts.maxPrefixes, 3)
    assert.equal(opts.maxSuffixes, 3)

    const prefixes = opts.options.filter(o => o.kind === 'prefix')
    const uniqFams: string[] = []
    const fourPre: { modId: string }[] = []
    for (const p of prefixes) {
      if (!uniqFams.includes(p.family)) {
        uniqFams.push(p.family)
        fourPre.push({ modId: p.modId })
      }
      if (fourPre.length === 4) break
    }
    assert.throws(() => validateAndResolveTargets(item, fourPre), /Too many prefixes/)
  })

  it('quotes materials, 15% fee, optional +25% insurance (0% miss), and preserves influence on synthesis', () => {
    const { market, orders, bus, item } = setup()
    const opts = craftOptionsForItem(item)
    const picked: { modId: string }[] = []
    const fams = new Set<string>()
    for (const o of opts.options) {
      if (o.tier === 1 && !fams.has(o.family)) {
        fams.add(o.family)
        picked.push({ modId: o.modId })
        if (picked.length === 3) break
      }
    }
    const uninsured = quoteCraftOrder(item, picked, false, market)
    const insured = quoteCraftOrder(item, picked, true, market)
    assert.ok(uninsured.materialsChaos >= 10)
    assert.ok(uninsured.feeChaos >= 10)
    assert.equal(uninsured.insuranceChaos, 0)
    assert.ok(insured.insuranceChaos > 0)
    assert.equal(insured.missChance, 0)
    assert.ok(insured.totalChaos > uninsured.totalChaos)

    const crafted = synthesizeCraftResult(item, uninsured.targets, 12345)
    assert.equal(crafted.baseType, item.baseType)
    assert.equal(crafted.ilvl, item.ilvl)
    assert.deepEqual(crafted.influences, { shaper: true })
    for (const t of uninsured.targets) {
      assert.ok(crafted.mods?.some(m => m.id === t.modId), `crafted item should contain ${t.modId}`)
    }

    const events: string[] = []
    bus.subscribe('tester', e => { if (e.type === 'craft_order') events.push(e.data.status) })
    const row = orders.create('tester@Allflame', 'tester', 'Allflame', item, insured, 1_000_000)
    assert.equal(row.status, 'waiting')
    // Start crafting
    orders.tick(row.startAt + 1000, () => 0)
    assert.equal(orders.get(row.id, 'tester@Allflame')?.status, 'crafting')
    // Insured never misses even when rollFn returns 0
    orders.tick(row.dueAt + 1000, () => 0)
    const done = orders.get(row.id, 'tester@Allflame')!
    assert.equal(done.status, 'ready')
    assert.ok(done.result)
    assert.deepEqual(events, ['crafting', 'ready'])
  })

  it('allows cancel only while waiting and returns original base on miss', () => {
    const { market, orders, item } = setup()
    const opts = craftOptionsForItem(item)
    const picked = opts.options.slice(0, 1).map(o => ({ modId: o.modId }))
    const q = quoteCraftOrder(item, picked, false, market)
    const r1 = orders.create('p@Allflame', 'p', 'Allflame', item, q, 1000)
    const cancelled = orders.cancel(r1.id, 'p@Allflame')
    assert.equal(cancelled.status, 'cancelled_ready')
    assert.equal(cancelled.result?.baseType, item.baseType)

    const r2 = orders.create('p@Allflame', 'p', 'Allflame', item, { ...q, insured: false, missChance: 0.5 }, 1000)
    orders.tick(r2.dueAt + 1000, () => 0.1) // miss!
    const missed = orders.get(r2.id, 'p@Allflame')!
    assert.equal(missed.status, 'missed')
    assert.equal(missed.result?.baseType, item.baseType)
  })
})
