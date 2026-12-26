import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { EventBus } from '../src/domain/event-bus.ts'
import { WantedOrders, quoteWantedBulk, quoteWantedItem, resolveBulkType } from '../src/domain/wanted-orders.ts'
import { baseByName } from '../src/domain/catalog.ts'
import type { Offer } from '../src/domain/types.ts'

function setup() {
  const db = new DatabaseSync(':memory:')
  const bridge = new SimulatedInventory(db)
  const rates = new RateSource()
  const market = new Market(db, bridge, rates, 7, { persist: false })
  const bus = new EventBus()
  const wanted = new WantedOrders(db, market, bus)
  return { db, market, bus, wanted }
}

describe('WantedOrders', () => {
  it('resolves short currency IDs for bulk buy orders and quotes against Faustus', () => {
    const { market, wanted } = setup()
    const divMeta = resolveBulkType('divine')
    assert.ok(divMeta.startsWith('Metadata/Items/Currency/'))
    const q = quoteWantedBulk('divine', 5, 200, market)
    assert.equal(q.kind, 'bulk')
    assert.equal(q.bidChaos, 1000)

    const order = wanted.createBulk('buyer@Allflame', 'buyer', 'Allflame', 'divine', 10, 200, 6, 1_000_000)
    assert.equal(order.status, 'open')
    assert.equal(order.qtyWanted, 10)
    // Forced tick fills a chunk or completes
    wanted.tick(1_005_000, 5000, () => 0)
    const after = wanted.get(order.id, 'buyer@Allflame')!
    assert.ok(after.qtyFilled >= 1)
  })

  it('snipes matching incoming item offers and tracks savings', () => {
    const { market, bus, wanted } = setup()
    const events: string[] = []
    bus.subscribe('alice', e => { if (e.type === 'wanted_order') events.push(e.data.status) })
    const query = { query: { filters: { type_filters: { filters: { category: { option: 'armour.boots' } } } } } }
    const q = quoteWantedItem(query, 100, market)
    assert.equal(q.kind, 'item')
    const order = wanted.createItem('alice@Allflame', 'alice', 'Allflame', query, 100, 6, 1_000_000)
    const base = baseByName.get('Titan Greaves')!
    const offer: Offer = {
      id: 'offer-snipe-1',
      item: { id: 'item-snipe-1', name: 'Swift Stride', baseType: base.name, slot: 'boots', rarity: 'rare', category: base.category, class: base.class, ilvl: 84, w: 2, h: 2, meta: false, icon: base.icon, mods: [] },
      price: { amount: 65, currency: 'chaos' },
      priceChaos: 65,
      fairValueChaos: 80,
      seller: null,
      indexedAt: 1_000_000,
      expiresAt: 9_000_000,
    }
    market.offers.set(offer.id, offer)
    const hits = wanted.onOffer(offer, 1_000_500)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].status, 'ready')
    assert.equal(hits[0].spentChaos, 65)
    assert.equal(hits[0].budgetChaos - hits[0].spentChaos, 35)
    assert.equal(market.offers.has(offer.id), false)
    assert.deepEqual(events, ['ready'])
    // Cancelled open order test
    const open2 = wanted.createItem('alice@Allflame', 'alice', 'Allflame', query, 40, 6, 2_000_000)
    const { refundChaos } = wanted.cancel(open2.id, 'alice@Allflame')
    assert.equal(refundChaos, 40)
  })
})
