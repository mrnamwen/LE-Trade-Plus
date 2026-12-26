// The Services tab's data (server/src/api/services.ts) and its actions; carried out in game by the le-trade-plus mod.
import { api } from '../../shared/api'
import { session, toast } from '../../shared/session'
import { trServiceError } from '../../i18n/server'

export interface WantedMod { trade: string; text: string; min: number }
export interface Candidate { itemId: number; name: string; where: string }
export type JobStatus = 'accepted' | 'done' | 'failed' | null
export type BotRole = 'damage' | 'defense' | 'utility' | 'link' | 'curse' | 'mf'
export interface BotSupportGem { id: string; name: string; slot: string; gemLevel: number; quality: number }
export interface BotAuraDetail {
  id: string; name: string; slot: string; gemLevel: number; effectiveLevel: number; quality: number
  supportEffectPct: number; perAuraEffectPct: number; totalAuraEffectPct: number
}
export interface BotAuraEffectBreakdown {
  tree: number; ascendancy: number; anoint: number; mastery: number; gear: number; clusters: number
  allyBase: number; base: number; average: number
}
export interface Bot {
  id: string; name: string; cls: string; ascendancy: string; level: number; role: BotRole; stage: string
  auras: string[]; auraDetails: BotAuraDetail[]
  links: BotSupportGem[]; curses: BotSupportGem[]; mf: { iir: number; iiq: number }
  auraEffect: number; auraEffectBreakdown: BotAuraEffectBreakdown
  ascendancyBonuses: string[]
  build: { id: string; title: string; url: string; treeNodeCount: number }
  mtx: { id: string; title: string; author: string; theme: string; url: string; pieceCount: number }
  strength: number; priceDiv: number; priceChaos: number
}
export interface Wanted { id: string; buyer: string; slot: string; base?: string; mods: WantedMod[]; payChaos: number; expiresAt: number; candidates: Candidate[] }
export interface Bulk { id: string; buyer: string; what: string; amount: number; eachChaos: number; marketEachChaos: number; expiresAt: number; have: number }
export interface Craft { id: string; client: string; slot: string; base: string; ilvl: number; mods: WantedMod[]; rewardChaos: number; minutes: number; expiresAt: number; status: JobStatus; due: number | null; candidates: Candidate[] }
export interface Boss { id: string; client: string; boss: string; key: string; keyChaos: number; rewardChaos: number; expiresAt: number; status: JobStatus; due: number | null; note: string | null }

// ---- Order a Craft ----
export interface CraftableBase {
  itemId: number; name: string; baseType: string; slot: string; ilvl: number; rarity: string; where: string
  fracturedCount: number; influences: string[]; synthesised: boolean
}
export interface CraftTargetOption {
  modId: string; family: string; label: string; name: string; kind: 'prefix' | 'suffix'
  tier: number; tierCount?: number; level: number; weight: number
}
export interface CraftOptionsResponse {
  baseType: string; ilvl: number; maxPrefixes: number; maxSuffixes: number
  lockedPrefixes: number; lockedSuffixes: number
  fracturedMods: { id: string; kind: string; text: string }[]
  options: CraftTargetOption[]
}
export interface CraftOrderQuote {
  baseType: string; ilvl: number; targets: CraftTargetOption[]; insured: boolean
  materialsChaos: number; feeChaos: number; insuranceChaos: number; totalChaos: number
  missChance: number; estimatedMinutes: number; craftPath?: string
}
export type CraftOrderStatus = 'waiting' | 'crafting' | 'ready' | 'missed' | 'cancelled_ready' | 'claimed'
export interface CraftOrderRow {
  id: string; status: CraftOrderStatus; base: { name: string; baseType: string; ilvl: number }
  targets: CraftTargetOption[]; insured: boolean
  materialsChaos: number; feeChaos: number; totalChaos: number; missChance: number
  crafter: string; createdAt: number; startAt: number; dueAt: number
  result: { name: string; baseType: string } | null; note: string | null
}

// ---- Post a Wanted Request ----
export type WantedOrderStatus = 'open' | 'ready' | 'expired' | 'cancelled' | 'claimed'
export interface WantedOrderRow {
  id: string; kind: 'item' | 'bulk'; status: WantedOrderStatus
  spec: { summary?: string; estFairChaos?: number; type?: string; what?: string; eachChaos?: number; marketEachChaos?: number }
  budgetChaos: number; spentChaos: number; qtyWanted: number; qtyFilled: number; qtyClaimed: number
  result: { name: string; baseType: string } | null; createdAt: number; expiresAt: number; note: string | null
}
export interface WantedQuote {
  kind: 'item' | 'bulk'; marketChaos: number; bidChaos: number; ratio: number
  pace: 'instant' | 'fast' | 'normal' | 'slow' | 'rare'; summary: string
}

export interface Svc {
  character: string; divineChaos: number; maxBots: number; botMinutes: number; maxBossJobs: number
  bots: Bot[]; myBots: { botId: string; name: string; until: number }[]
  wanted: Wanted[]; bulk: Bulk[]; crafts: Craft[]; bosses: Boss[]
  craftableBases?: CraftableBase[]
  craftOrders?: CraftOrderRow[]
  myWantedOrders?: WantedOrderRow[]
  history: { id: string; kind: string; status: 'done' | 'failed'; at: number; note: string | null; job: { boss?: string; base?: string; slot?: string; what?: string } }[]
}

const url = (path: string) => `/api/le/profiles/${encodeURIComponent(session.profile)}/services${path}`
export const load = () => api<Svc>('GET', url(''))

export const fetchCraftOptions = (itemId: number) =>
  api<CraftOptionsResponse>('GET', url(`/craft-options?itemId=${encodeURIComponent(String(itemId))}`))
export const quoteCraftOrderApi = (itemId: number, targets: { modId: string }[], insured: boolean) =>
  api<CraftOrderQuote>('POST', url('/craft-orders/quote'), { itemId, targets, insured })
export const quoteWantedOrderApi = (body: Record<string, unknown>) =>
  api<WantedQuote>('POST', url('/wanted-orders/quote'), body)

/** Runs an action; toasts its message or its error. True when it went through. */
export async function act(path: string, body: unknown = {}, method: 'POST' | 'DELETE' = 'POST'): Promise<boolean> {
  try {
    const r = await api<{ message?: string }>(method, url(path), method === 'DELETE' ? undefined : body)
    if (r.message) toast(r.message, 'success', 5000)
    return true
  } catch (e) {
    toast(trServiceError((e as Error).message), 'error', 6000)
    return false
  }
}

export const minutesLeft = (t: number) => Math.max(0, Math.ceil((t - Date.now()) / 60_000))
/** "PurityOfElements" -> "Purity Of Elements". */
export const auraName = (id: string) => id.replace(/([a-z])([A-Z])/g, '$1 $2')
