// P5 step 1: every generated item converts to an /item_give spec whose base and mod ids LocalExile knows
// (checked against the crafter export, le-trade/data-import/crafter.jsonl, when it is there).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { phaseTable } from '../src/domain/data.ts'
import { catalogUniques } from '../src/domain/catalog.ts'
import { generateItem, rollUnique } from '../src/domain/generator.ts'
import { toGiveSpec, rareNameKeys } from '../src/domain/item-spec.ts'
import { fromGameItem } from '../src/domain/game-item.ts'
import { Rng } from '../src/domain/rng.ts'
import type { Item } from '../src/domain/types.ts'

const crafterFile = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data-import', 'crafter.jsonl')
const crafter = existsSync(crafterFile)
  ? readFileSync(crafterFile, 'utf8').split(/\r?\n/).filter(l => l.startsWith('{')).map(l => JSON.parse(l) as { type: string; id?: string })
  : null
const baseIds = new Set(crafter?.filter(x => x.type === 'base').map(x => x.id))
const gameBaseIds = new Set<string>()
const modIds = new Set(crafter?.filter(x => x.type === 'mod').map(x => x.id))
// /item_give takes any Mods.dat row (lab enchants, veiled, unique mods), which the crafter export does not list:
// LocalExile's client.db has them all (LE_LOCALEXILE_DIR, default the release folder).
const clientDb = join(process.env.LE_LOCALEXILE_DIR ?? 'C:/Games/LocalExile 3.29.0/LocalExile', 'data', 'client.db')
if (crafter && existsSync(clientDb)) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(clientDb, { readOnly: true })
  for (const r of db.prepare('SELECT Id FROM Mods').all() as { Id: string }[]) modIds.add(r.Id)
  for (const r of db.prepare('SELECT Id FROM BaseItemTypes').all() as { Id: string }[]) gameBaseIds.add(r.Id)
  db.close()
}

const notCraftable = new Set<string>()
function check(items: Item[], label: string) {
  const unknownBase = new Map<string, number>(), unknownMod = new Map<string, number>()
  for (const it of items) {
    const s = toGiveSpec(it)
    assert.ok(s.base.startsWith('Metadata/'), `${label}: base ${s.base}`)
    assert.ok(s.itemLevel >= 1 && s.itemLevel <= 100)
    assert.equal(s.fractured ?? 0, (it.mods ?? []).filter(m => m.fractured).length)
    if (s.fractured) assert.ok(s.mods.filter(m => m.section === 'explicit').slice(0, s.fractured).every((m, i) => m.id === (it.mods ?? []).filter(x => x.fractured)[i].id))
    if (!crafter) continue
    // Not in the crafter export = not craftable (tinctures): /item_give refuses it, the le-trade-bridge mod gives it (P5 step 4).
    if (!baseIds.has(s.base)) {
      if (gameBaseIds.has(s.base)) notCraftable.add(s.base)
      else unknownBase.set(s.base, (unknownBase.get(s.base) ?? 0) + 1)
    }
    for (const m of s.mods) if (!modIds.has(m.id)) unknownMod.set(m.id, (unknownMod.get(m.id) ?? 0) + 1)
  }
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 15)
  assert.deepEqual(top(unknownBase), [], `${label}: bases LocalExile does not know`)
  assert.deepEqual(top(unknownMod), [], `${label}: mods LocalExile does not know`)
}

for (const phase of phaseTable.phases) {
  test(`rares, magic and normal items convert (${phase.id})`, () => {
    const rng = new Rng(42)
    const items = Array.from({ length: 1000 }, () => generateItem(rng, phase))
    check(items, phase.id)
    const rares = items.filter(i => i.rarity === 'rare')
    const named = rares.filter(i => toGiveSpec(i).name).length
    assert.equal(named, rares.length, `rare names without word keys: ${[...new Set(rares.filter(i => !rareNameKeys(i.name)).map(i => i.name))].slice(0, 10)}`)
  })
}

test('every unique converts and names itself', () => {
  const phase = phaseTable.phases.find(p => p.id === 'week1')!
  const rng = new Rng(7)
  const items = catalogUniques.flatMap(u => [rollUnique(rng, u, phase), rollUnique(rng, u, phase, true)])
  check(items, 'uniques')
  for (const it of items) assert.equal(toGiveSpec(it).unique, it.name.replace(/^Foulborn /, ''))
  if (notCraftable.size) console.log(`not craftable (needs le-trade-bridge): ${[...notCraftable].join(', ')}`)
  // Tinctures and Heist trinkets are not in the crafter export; the le-trade-bridge path gives them (trinkets untested in game).
  assert.ok([...notCraftable].every(b => b.startsWith('Metadata/Items/Tinctures/') || b.startsWith('Metadata/Items/Trinkets/')), `unexpected non-craftable bases: ${[...notCraftable]}`)
})

test('cluster-jewel theme rows become the game stat\'s one-based value', () => {
  // PassiveTreeExpansionSkills row 15 is Chaos Damage; LocalExile's local_jewel_expansion_passive_node_index
  // is one-based (row + 1, with 0 meaning none). The catalog stores the raw row, so /item_give needs +1.
  const item = {
    id: 'cluster-theme-regression', name: '', baseType: 'Large Cluster Jewel', rarity: 'rare', ilvl: 84, quality: 0,
    identified: false, enchants: [{ id: 'JewelExpansionPassiveNodes', values: [15, 8] }], mods: [],
  } as unknown as Item
  const spec = toGiveSpec(item)
  assert.equal(spec.base, 'Metadata/Items/Jewels/JewelPassiveTreeExpansionLarge')
  assert.deepEqual(spec.mods.find(m => m.id === 'JewelExpansionPassiveNodes')?.values, [16, 8])
})

test('cluster-jewel fromGameItem decodes 1-based LocalExile values and round-trips toGiveSpec', () => {
  const minionItem = fromGameItem({
    base: 'Metadata/Items/Jewels/JewelPassiveTreeExpansionLarge',
    baseName: 'Large Cluster Jewel',
    name: 'Test Minion',
    rarity: 'rare',
    ilvl: 84,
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
    // 1-based value 17 = 0-based row 16 (Minions deal 10% increased Damage), NOT row 15 (Chaos Damage).
    mods: [{ id: 'JewelExpansionPassiveNodes', section: 'enchant', values: [17, 8] }],
  }, 'cluster-roundtrip-minion')
  const minionText = minionItem.enchants?.[0]?.lines.map(l => l.text).join(' | ') ?? ''
  assert.match(minionText, /Minions deal 10% increased Damage/i)
  assert.doesNotMatch(minionText, /Chaos Damage/i)
  assert.deepEqual(toGiveSpec(minionItem).mods.find(m => m.id === 'JewelExpansionPassiveNodes')?.values, [17, 8])

  const fireItem = fromGameItem({
    base: 'Metadata/Items/Jewels/JewelPassiveTreeExpansionLarge',
    baseName: 'Large Cluster Jewel',
    name: 'Test Fire',
    rarity: 'rare',
    ilvl: 84,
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
    // 1-based value 13 = 0-based row 12 (Fire Damage), NOT row 11 (Physical Damage).
    mods: [{ id: 'JewelExpansionPassiveNodes', section: 'enchant', values: [13, 8] }],
  }, 'cluster-roundtrip-fire')
  const fireText = fireItem.enchants?.[0]?.lines.map(l => l.text).join(' | ') ?? ''
  assert.match(fireText, /Fire Damage/i)
  assert.doesNotMatch(fireText, /Physical Damage/i)
  assert.deepEqual(toGiveSpec(fireItem).mods.find(m => m.id === 'JewelExpansionPassiveNodes')?.values, [13, 8])
})

test('all cluster jewels in standard-mirrors.json decode valid themes', () => {
  const smPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'standard-mirrors.json')
  const sm = JSON.parse(readFileSync(smPath, 'utf8')) as { items?: any[] } | any[]
  const list = Array.isArray(sm) ? sm : sm.items ?? []
  let checked = 0
  for (const entry of list) {
    const raw = entry.item ?? entry
    if (!(raw.mods ?? []).some((m: { id: string }) => m.id === 'JewelExpansionPassiveNodes')) continue
    const decoded = fromGameItem(raw, `sm-${checked}`)
    const enchant = decoded.enchants?.find(m => m.id === 'JewelExpansionPassiveNodes')
    assert.ok(enchant, `missing enchant on mirror cluster jewel ${raw.name}`)
    assert.ok(enchant.lines.length >= 2, `missing theme line on mirror cluster jewel ${raw.name} (${JSON.stringify(raw.mods)})`)
    checked++
  }
  assert.ok(checked >= 90, `expected >= 90 cluster jewels in standard-mirrors.json, saw ${checked}`)
})
