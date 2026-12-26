import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { EventBus } from '../src/domain/event-bus.ts'
import { LiveSearchEngine } from '../src/domain/live-search.ts'
import { search } from '../src/api/trade.ts'
import { baseByName } from '../src/domain/catalog.ts'
import type { Offer } from '../src/domain/types.ts'

describe('LiveSearchEngine', () => {
  it('matches parity with trade search(), deduplicates offers, and emits EventBus events', () => {
    const db = new DatabaseSync(':memory:')
    const bridge = new SimulatedInventory(db)
    const rates = new RateSource()
    const market = new Market(db, bridge, rates, 19, { persist: false })
    const bus = new EventBus()
    const engine = new LiveSearchEngine(db, market, bus)

    const seen: string[] = []
    bus.subscribe('exile', e => { if (e.type === 'live_match') seen.push(e.data.offerId) })

    const query = {
      query: {
        status: { option: 'any' },
        filters: {
          type_filters: { filters: { category: { option: 'armour.boots' } } },
          trade_filters: { filters: { price: { max: 50 } } },
        },
      },
    }
    const watcher = engine.create('exile', 'Cheap Boots', query)
    const base = baseByName.get('Titan Greaves')!
    const offer: Offer = {
      id: 'ls-offer-1',
      item: { id: 'ls-item-1', name: 'Fast Feet', baseType: base.name, slot: 'boots', rarity: 'rare', category: base.category, class: base.class, ilvl: 84, w: 2, h: 2, meta: false, icon: base.icon, mods: [] },
      price: { amount: 25, currency: 'chaos' },
      priceChaos: 25,
      fairValueChaos: 40,
      seller: null,
      indexedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
    }
    market.offers.set(offer.id, offer)
    assert.ok(search(market, query).includes(offer.id), 'trade search must match the same offer')

    const hits1 = engine.onOffer(offer)
    const hits2 = engine.onOffer(offer) // duplicate!
    assert.equal(hits1.length, 1)
    assert.equal(hits2.length, 0)
    assert.deepEqual(seen, ['ls-offer-1'])
    assert.equal(engine.list('exile')[0].matchCount, 1)

    // Paused watcher should not match new offers
    engine.update('exile', watcher.id, { enabled: false })
    const offer2: Offer = { ...offer, id: 'ls-offer-2' }
    assert.equal(engine.onOffer(offer2).length, 0)

    // Delete works
    assert.equal(engine.remove('exile', watcher.id), true)
    assert.equal(engine.list('exile').length, 0)
  })
})
