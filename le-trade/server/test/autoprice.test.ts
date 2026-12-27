import { test } from 'node:test'
import assert from 'node:assert/strict'
import { autoPriceNotes, autoPriceNotesWithValues } from '../src/api/le.ts'
import { fromGameItem, type GameItem } from '../src/domain/game-item.ts'
import { uniqueByName } from '../src/domain/catalog.ts'
import { phaseTable, valuation } from '../src/domain/data.ts'
import { RateSource } from '../src/domain/rates.ts'
import { fairValueChaos, rollQuality } from '../src/domain/valuation.ts'
import { playerMinutes } from '../src/domain/agents/buyers.ts'
import { rollUnique } from '../src/domain/generator.ts'
import { Rng } from '../src/domain/rng.ts'

test('auto price: whole Mirrors within 5%, Divines from 5 Divines (1-5 only within 5%), else Chaos; nothing for junk or unreadable items', () => {
  const fair = new Map([[1, 4200], [2, 37.4], [3, 0.4], [5, 210], [6, 300_000], [7, 150_000], [8, 315], [9, 1029], [10, 1150], [11, 399_000], [12, 240_000]])
  const rate: Record<string, number> = { chaos: 1, divine: 210, mirror: 200_000 }
  const market = {
    fairValue: (item: { id: string }) => { const id = Number(item.id.split(':')[1]); if (id === 4) throw new TypeError('bad'); return fair.get(id) ?? 0 },
    toChaos: (p: { amount: number; currency: string }) => p.amount * (rate[p.currency] ?? 0),
  }
  const item = { base: 'x' } as unknown as GameItem
  const toItem = (_g: GameItem, id: string) => ({ id }) as never
  const notes = autoPriceNotes(market as never, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(itemId => ({ itemId, item })), toItem)
  assert.deepEqual(notes, { 1: '~price 20 divine', 2: '~price 37 chaos', 5: '~price 1 divine', 6: '~price 1429 divine', 7: '~price 714 divine',
    8: '~price 315 chaos', 9: '~price 5 divine', 10: '~price 5 divine', 11: '~price 2 mirror', 12: '~price 1143 divine' })
})

test('a race reward uses its implicit and explicit rolls, and its price can attract a simulated buyer', () => {
  const phase = phaseTable.phases.find(p => p.id === 'week1')!
  const rates = new RateSource()
  rates.setDay(phase.leagueDay)
  const item: GameItem = {
    name: "Demigod's Stride", base: 'Metadata/Items/Armours/Boots/BootsDemigods1', baseName: 'Golden Caligae',
    rarity: 'unique', ilvl: 100, quality: 0, identified: true, corrupted: false, mirrored: false, split: false,
    synthesised: false, fractured: 0, stack: 1, influences: [], sockets: [],
    mods: [
      { id: 'AllResistancesImplictBootsDemigods1', section: 'implicit', values: [14] },
      { id: 'ItemFoundRarityIncreaseUniqueBootsDemigods1', section: 'explicit', values: [27] },
      { id: 'MovementVeolcityUniqueBootsDemigods1', section: 'explicit', values: [20] },
    ],
  }
  const copy = fromGameItem(item, 'stride')
  assert.equal(rollQuality(copy), 0.725)
  const { notes, values } = autoPriceNotesWithValues({
    fairValue: it => fairValueChaos(it, phase), toChaos: p => p.amount * rates.chaosPer(p.currency),
  }, [{ itemId: 1, item }])
  const [, amount, currency] = notes[1].split(' ')
  const ask = Number(amount) * rates.chaosPer(currency)
  assert.ok(values[1] > rates.chaosPer('mirror'))
  assert.ok(Math.abs(ask - values[1]) <= 0.05 * values[1])
  assert.ok(Number.isFinite(playerMinutes(copy, ask, values[1], phase)))
  item.mods[0].values = [8]
  assert.ok(fairValueChaos(fromGameItem(item, 'lower'), phase) < values[1])
})

test('the configurable reward estimate covers other prizes without repricing ordinary or priced uniques', () => {
  const phase = phaseTable.phases.find(p => p.id === 'week4')!
  const roll = (name: string) => rollUnique(new Rng(7), uniqueByName.get(name)!, phase)
  const prize = roll('Talisman of the Victor')
  const ordinary = roll("Atziri's Mirror") // only its alternate art is a race prize
  const priced = roll('Tabula Rasa')
  const fair = (item: typeof prize) => fairValueChaos(item, phase)
  const settings = valuation.unpricedUnique!
  const original = settings.raceRewardMirrors
  const ordinaryValue = fair(ordinary), pricedValue = fair(priced), prizeValue = fair(prize)
  try {
    settings.raceRewardMirrors = original / 2
    assert.ok(Math.abs(fair(prize) * 2 - prizeValue) <= 3)
    assert.equal(fair(ordinary), ordinaryValue)
    assert.equal(fair(priced), pricedValue)
    settings.raceRewardMirrors = 0
    assert.ok(fair(prize) < 10)
  } finally { settings.raceRewardMirrors = original }
})
