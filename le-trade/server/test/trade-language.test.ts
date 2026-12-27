import assert from 'node:assert/strict'
import test from 'node:test'
import { pseudoIds, searchStats } from '../src/domain/catalog.ts'
import { formatUi, tText } from '../../web/src/i18n/data.ts'
import { setPack } from '../../web/src/i18n/pack.ts'
import ru from '../../web/src/i18n/ru.ts'
import zh from '../../web/src/i18n/zh.ts'
import { translateResponse, trServiceError, trTradeStat } from '../../web/src/i18n/server.ts'
import { data, statById, statOfLine } from '../../web/src/trade/store.ts'

// The stat endpoint only offers pseudo stats that the search engine implements.
const groups = searchStats.map(g => g.id === 'pseudo' ? { ...g, entries: g.entries.filter(e => pseudoIds.has(e.id)) } : g)
const entries = groups.flatMap(g => g.entries)

test('English stat picker and selected filters keep the original labels and clipboard matching', () => {
  setPack(null)
  data.stats = groups
  for (const e of entries) {
    assert.equal(trTradeStat(e.id, e.text), e.text, e.id)
    assert.equal(statById(e.id)?.text, e.text, e.id)
  }
  const life = statOfLine('explicit', '+67 to maximum Life')
  assert.equal(life?.id, 'explicit.stat_3299347043')
  assert.deepEqual(life?.values, [67])
  assert.equal(trServiceError('time ran out'), 'time ran out')
})

test('stat translations stay in their language pack, including fallback shapes and tooltip values', t => {
  t.after(() => setPack(null))
  const id = 'pseudo.pseudo_total_life'
  const label = '+# total maximum Life'
  const extra = '25% chance to Unnerve Enemies for 4 seconds on Hit with Spells'
  setPack(zh)
  assert.equal(trTradeStat(id, label), '+# 最大生命值')
  assert.equal(trTradeStat(id, '+75 total maximum Life'), '+75 最大生命值')
  assert.match(trTradeStat(undefined, extra), /\p{Script=Han}/u)
  assert.equal(trServiceError('time ran out'), '时间已到')
  const translated = translateResponse('/api/trade/data/stats', { result: groups }) as { result: typeof groups }
  assert.equal(translated.result.find(g => g.id === 'pseudo')?.entries.find(e => e.id === id)?.text, label)

  setPack(ru)
  assert.equal(trTradeStat('explicit.stat_1509134228', '25% increased Physical Damage'), '25% увеличение физического урона')
  assert.equal(trTradeStat(undefined, extra), extra)
  for (const e of entries) assert.doesNotMatch(trTradeStat(e.id, e.text), /\p{Script=Han}/u, e.id)
  assert.equal(trServiceError('time ran out'), 'time ran out')
  const services = { message: 'time ran out', bots: [{ cls: 'Witch' }] }
  assert.deepEqual(translateResponse('/api/le/profiles/Exile/services', services), services)

  setPack(null)
  assert.equal(trTradeStat(id, label), label)
})

test('shop confirmations and service labels follow the selected language', t => {
  t.after(() => setPack(null))
  const prompt = () => formatUi('Buy {0} for {1}? Payment comes from your in-game stash.',
    tText('Stash Tab') ?? 'Stash Tab', tText('10 Chaos Orbs') ?? '10 Chaos Orbs')
  setPack(zh)
  assert.match(prompt(), /10 混沌石/)
  assert.equal(formatUi('Lv {0}', 21), '21 级')
  setPack(ru)
  assert.match(prompt(), /Сфер хаоса: 10/)
  assert.equal(formatUi('Lv {0}', 21), 'Ур. 21')
  setPack(null)
  assert.equal(prompt(), 'Buy Stash Tab for 10 Chaos Orbs? Payment comes from your in-game stash.')
  assert.equal(formatUi('Lv {0}', 21), 'Lv 21')
})
