// Mercenary Warrants (Metadata/Items/MapFragments/MercenaryWarrant): LocalExile 0.10.0-beta Mercenary module.
// Real build/class/skill/flavour data extracted from client.db into data/items/mercenary.json.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../paths.ts'
import type { Rng } from './rng.ts'
import type { Item, MercenaryMeta } from './types.ts'

export const MERCENARY_WARRANT_BASE = 'Metadata/Items/MapFragments/MercenaryWarrant'
export const MERCENARY_WARRANT_NAME = 'Mercenary Warrant'

interface MercClass { row: number; id: string; house: string; attr: number }
interface MercBuild { row: number; id: string; classRow: number; hash16: number; name: string; infamous: boolean; skills: string[] }
interface MercSkill { row: number; name: string; reqLevel: number; hash16: number; value: number }
interface MercDb { classes: MercClass[]; builds: MercBuild[]; skills: Record<string, MercSkill>; flavours: number[] }

export const mercDb = JSON.parse(readFileSync(join(DATA_DIR, 'items', 'mercenary.json'), 'utf8')) as MercDb
const classByRow = new Map(mercDb.classes.map(c => [c.row, c]))
const buildByHash = new Map(mercDb.builds.map(b => [b.hash16, b]))
const skillByName = new Map(Object.values(mercDb.skills).map(s => [s.name.toLowerCase(), s]))

const FIRST_NAMES = ['Alaric', 'Bram', 'Corvin', 'Daria', 'Elden', 'Fiora', 'Garrick', 'Helena', 'Ivor', 'Jora', 'Kael', 'Lira', 'Marek', 'Nessa', 'Orin', 'Petra', 'Quin', 'Rhea', 'Soren', 'Talia', 'Ulric', 'Vesper']
const SECOND_NAMES = ['Ashveil', 'Blackthorne', 'Crowe', 'Duskborn', 'Frostmere', 'Grimjaw', 'Hawke', 'Ironbark', 'Kestrel', 'Locke', 'Marrow', 'Nightfall', 'Oaken', 'Redgrave', 'Stormhand', 'Vane', 'Winter']

export function mercenaryClassName(classRow: number): string {
  const c = classByRow.get(classRow)
  if (!c) return 'Mercenary'
  return c.id.replace(/([a-z])([A-Z])/g, '$1 $2').trim() || c.house || 'Mercenary'
}

export function mercenaryPriceChaos(meta: MercenaryMeta): number {
  const levelBase = Math.max(5, Math.round(10 + Math.max(0, meta.level - 70) * 6))
  const infamousMult = meta.infamous ? 2.4 : 1.0
  let skillBonus = 0
  for (const sName of meta.skills) {
    const s = skillByName.get(sName.toLowerCase())
    if (s && s.value > 0) skillBonus += s.value * 2.5
  }
  return Math.max(5, Math.round((levelBase + skillBonus) * infamousMult))
}

export function generateMercenaryWarrant(rng: Rng): Item | null {
  const usable = mercDb.builds.filter(b => b.hash16 > 0 && b.skills.length > 0)
  if (!usable.length) return null
  const wantInfamous = rng.next() < 0.25
  const pool = usable.filter(b => b.infamous === wantInfamous)
  const build = (pool.length ? pool : usable)[rng.int(0, (pool.length ? pool : usable).length - 1)]
  const level = rng.int(75, 84)
  const eligible = build.skills
    .map(id => mercDb.skills[id])
    .filter((s): s is MercSkill => !!s && s.reqLevel <= level)
  const chosen: MercSkill[] = []
  const copy = [...eligible]
  const skillCount = Math.min(copy.length, rng.int(2, 4))
  for (let i = 0; i < skillCount; i++) {
    const idx = rng.int(0, copy.length - 1)
    chosen.push(copy.splice(idx, 1)[0])
  }
  const meta: MercenaryMeta = {
    buildHash: build.hash16,
    className: mercenaryClassName(build.classRow),
    buildName: build.name,
    level,
    infamous: build.infamous,
    firstName: rng.pick(FIRST_NAMES),
    secondName: rng.pick(SECOND_NAMES),
    skills: chosen.map(s => s.name),
    skillHashes: chosen.map(s => s.hash16),
    flavourHash: mercDb.flavours.length ? rng.pick(mercDb.flavours) : 0,
  }
  return {
    id: randomUUID(),
    name: `${build.infamous ? 'Infamous ' : ''}${build.name}`,
    baseType: MERCENARY_WARRANT_NAME,
    slot: 'map',
    category: 'mercenary',
    class: 'MercenaryWarrant',
    rarity: build.infamous ? 'unique' : 'rare',
    ilvl: level,
    w: 1,
    h: 1,
    meta: false,
    mercenary: meta,
    stats: {},
    mods: chosen.map(s => ({
      id: `merc_skill_${s.row}`,
      name: s.name,
      kind: 'prefix' as const,
      tier: 1,
      level,
      values: [],
      lines: [{ text: `Skill: ${s.name}` }],
    })),
  }
}

export function buildMercenaryFromGame(raw: {
  buildHash?: number; className?: string; buildName?: string; level?: number; infamous?: boolean
  firstNameHash?: number; secondNameHash?: number; flavourHash?: number; skills?: string[]; skillHashes?: number[]
}): MercenaryMeta | null {
  if (!raw.buildHash && !raw.buildName) return null
  const build = (raw.buildHash ? buildByHash.get(raw.buildHash) : undefined)
    ?? mercDb.builds.find(b => b.name.toLowerCase() === (raw.buildName ?? '').toLowerCase())
  const skills = raw.skills ?? []
  const skillHashes = raw.skillHashes?.length
    ? raw.skillHashes.filter(h => Number.isInteger(h) && h > 0)
    : skills.map(n => skillByName.get(n.toLowerCase())?.hash16 ?? 0).filter(h => h > 0)
  return {
    buildHash: build?.hash16 ?? raw.buildHash ?? 0,
    className: raw.className ?? (build ? mercenaryClassName(build.classRow) : 'Mercenary'),
    buildName: build?.name ?? raw.buildName ?? 'Mercenary',
    level: Math.max(1, Math.min(84, raw.level ?? 83)),
    infamous: raw.infamous ?? build?.infamous ?? false,
    firstName: 'Contract',
    secondName: 'Mercenary',
    ...(raw.firstNameHash && raw.firstNameHash > 0 ? { firstNameHash: raw.firstNameHash } : {}),
    ...(raw.secondNameHash && raw.secondNameHash > 0 ? { secondNameHash: raw.secondNameHash } : {}),
    ...(raw.flavourHash && raw.flavourHash > 0 ? { flavourHash: raw.flavourHash } : {}),
    skills,
    skillHashes,
  }
}
