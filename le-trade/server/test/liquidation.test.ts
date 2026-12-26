import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { EventBus } from '../src/domain/event-bus.ts'
import { LIQUIDATION_TIERS, Liquidations, previewLiquidation } from '../src/domain/liquidation.ts'
import { exchangeData } from '../src/domain/faustus.ts'
import type { StashSnapshot } from '../src/domain/wealth.ts'

function setup() {
  const db = new DatabaseSync(':memory:')
  const bridge = new SimulatedInventory(db)
  const rates = new RateSource()
  const market = new Market(db, bridge, rates, 11, { persist: false })
  const bus = new EventBus()
  const liq = new Liquidations(db, bus)
  // Pick a real non-raw-currency Faustus item (e.g. a Scarab or Essence).
  const nonRaw = Object.entries(exchangeData?.items ?? {}).find(([k, v]) => !k.includes('CurrencyRerollRare') && !k.includes('CurrencyModValues') && !k.includes('CurrencyDuplicate') && v.cat === 'Scarabs')
    ?? Object.entries(exchangeData?.items ?? {}).find(([k]) => !k.includes('CurrencyRerollRare') && !k.includes('CurrencyModValues') && !k.includes('CurrencyDuplicate'))!
  const snap: StashSnapshot = {
    protocol: 1, account: 'tester', league: 'Allflame', character: 'Tester', gold: 1000, updated: new Date().toISOString(),
    inventory: [], earnings: [],
    tabs: [
      {
        tab: 0, name: 'Dump', type: 'Normal', position: 0, hidden: false, colour: null,
        items: [
          { itemId: 1, x: 0, y: 0, item: { base: 'Metadata/Items/Currency/CurrencyRerollRare', rarity: 'currency', stack: 200, ilvl: 1, quality: 0, identified: true, corrupted: false, mirrored: false, split: false, synthesised: false, fractured: 0, influences: [], sockets: [], mods: [] } as never },
          { itemId: 2, x: 1, y: 0, item: { base: 'Metadata/Items/Currency/CurrencyModValues', rarity: 'currency', stack: 5, ilvl: 1, quality: 0, identified: true, corrupted: false, mirrored: false, split: false, synthesised: false, fractured: 0, influences: [], sockets: [], mods: [] } as never },
          { itemId: 3, x: 2, y: 0, item: { base: nonRaw[0], rarity: 'currency', stack: 50, ilvl: 1, quality: 0, identified: true, corrupted: false, mirrored: false, split: false, synthesised: false, fractured: 0, influences: [], sockets: [], mods: [] } as never },
        ],
      },
      {
        tab: 1, name: 'KeepMe', type: 'Normal', position: 1, hidden: false, colour: null,
        items: [
          { itemId: 4, x: 0, y: 0, item: { base: nonRaw[0], rarity: 'currency', stack: 100, ilvl: 1, quality: 0, identified: true, corrupted: false, mirrored: false, split: false, synthesised: false, fractured: 0, influences: [], sockets: [], mods: [] } as never },
        ],
      },
    ],
  }
  return { market, bus, liq, snap, nonRawKey: nonRaw[0] }
}

describe('Liquidations', () => {
  it('enforces exact 4 user tiers (85% / 90% / 94% / 100%)', () => {
    assert.equal(LIQUIDATION_TIERS.instant.rate, 0.85)
    assert.equal(LIQUIDATION_TIERS.standard.rate, 0.90)
    assert.deepEqual([LIQUIDATION_TIERS.standard.minMinutes, LIQUIDATION_TIERS.standard.maxMinutes], [2, 5])
    assert.equal(LIQUIDATION_TIERS.patient.rate, 0.94)
    assert.deepEqual([LIQUIDATION_TIERS.patient.minMinutes, LIQUIDATION_TIERS.patient.maxMinutes], [10, 25])
    assert.equal(LIQUIDATION_TIERS.consignment.rate, 1.00)
    assert.deepEqual([LIQUIDATION_TIERS.consignment.minMinutes, LIQUIDATION_TIERS.consignment.maxMinutes], [30, 45])
  })

  it('scopes strictly to selected tabs and excludes Chaos/Divine by default', () => {
    const { market, snap, nonRawKey } = setup()
    const pDefault = previewLiquidation(snap, market, 150, { tabIds: [0], tier: 'instant' })
    assert.equal(pDefault.lines.length, 1)
    assert.equal(pDefault.lines[0].type, nonRawKey)
    assert.equal(pDefault.lines[0].qty, 50, 'must NOT include tab 1 qty (100)')

    const pWithRaw = previewLiquidation(snap, market, 150, { tabIds: [0], tier: 'consignment', includeRawCurrency: true })
    assert.equal(pWithRaw.lines.length, 3)
    assert.equal(pWithRaw.netChaos, Math.round(pWithRaw.grossChaos))
  })

  it('persists deferred consignment payouts until dueAt', () => {
    const { market, bus, liq, snap } = setup()
    const events: string[] = []
    bus.subscribe('tester', e => { if (e.type === 'liquidation') events.push(e.data.status) })
    const preview = previewLiquidation(snap, market, 150, { tabIds: [0], tier: 'consignment' })
    const row = liq.record('tester@Allflame', 'tester', 'Allflame', preview, 1_000_000, () => 0.5)
    assert.equal(row.status, 'pending')
    assert.equal(liq.duePending(1_000_000).length, 0)
    assert.ok(row.dueAt >= 1_000_000 + 30 * 60_000 && row.dueAt <= 1_000_000 + 45 * 60_000)
    const due = liq.duePending(row.dueAt + 1)
    assert.equal(due.length, 1)
    liq.markPaid(due[0], preview.payoutText, row.dueAt + 1)
    assert.equal(liq.duePending(row.dueAt + 2).length, 0)
    assert.deepEqual(events, ['paid'])
  })
})
