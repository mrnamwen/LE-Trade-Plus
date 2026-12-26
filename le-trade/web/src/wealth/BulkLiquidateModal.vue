<script setup lang="ts">
// Bulk Stash Liquidation ("TFT-style Bulk Sell") drawer/modal for WealthApp.vue.
// Four tiers: Instant (85%, immediate), Standard (90%, 2-5 min), Patient (94%, 10-25 min), Consignment (100%, 30-45 min).
// Raw currencies (Chaos, Divine, Mirror, Exalted, etc.) are excluded by default.
import { computed, onMounted, ref, watch } from 'vue'
import { api } from '../shared/api'
import { session, toast } from '../shared/session'
import type { WealthTab } from '../shared/api'

type TierId = 'instant' | 'standard' | 'patient' | 'consignment'
interface LiqTier { id: TierId; label: string; rate: number; minMinutes: number; maxMinutes: number }
interface LiqLine { type: string; name: string; category: string; qty: number; eachChaos: number; grossChaos: number; tabs: number[] }
interface LiqPreview {
  tier: LiqTier; tabIds: number[]; lines: LiqLine[]; grossChaos: number; netChaos: number
  payout: { currency: string; amount: number }[]; payoutText: string; totalStacks: number; estimatedMinutes: [number, number]
}
interface LiqRow {
  id: string; tier: TierId; status: 'pending' | 'paid'; rate: number; grossChaos: number; netChaos: number
  items: LiqLine[]; tabs: number[]; createdAt: number; dueAt: number; paidAt: number | null
}

const props = defineProps<{ tabs: WealthTab[]; divine: number }>()
const emit = defineEmits<{ close: []; done: [] }>()

const stashTabs = computed(() => props.tabs.filter(t => t.kind === 'stash').map(t => ({
  ...t,
  tabIndex: Number(t.id.replace('stash:', '')),
})))

const selectedTabs = ref<number[]>([])
const tier = ref<TierId>('instant')
const minStackChaos = ref(1)
const includeRawCurrency = ref(false)
const excluded = ref(new Set<string>())
const preview = ref<LiqPreview | null>(null)
const tiers = ref<LiqTier[]>([
  { id: 'instant', label: 'Instant', rate: 0.85, minMinutes: 0, maxMinutes: 0 },
  { id: 'standard', label: 'Standard', rate: 0.90, minMinutes: 2, maxMinutes: 5 },
  { id: 'patient', label: 'Patient', rate: 0.94, minMinutes: 10, maxMinutes: 25 },
  { id: 'consignment', label: 'Consignment', rate: 1.00, minMinutes: 30, maxMinutes: 45 },
])
const history = ref<LiqRow[]>([])
const loading = ref(false)
const busy = ref(false)
const err = ref('')

const baseUrl = () => `/api/le/wealth/${encodeURIComponent(session.profile)}`

async function loadHistory() {
  try {
    const r = await api<{ tiers: LiqTier[]; liquidations: LiqRow[] }>('GET', `${baseUrl()}/liquidations`)
    if (r.tiers?.length) tiers.value = r.tiers
    history.value = r.liquidations ?? []
  } catch { /* ignore */ }
}

async function refreshPreview() {
  err.value = ''
  if (!selectedTabs.value.length) { preview.value = null; return }
  loading.value = true
  try {
    preview.value = await api<LiqPreview>('POST', `${baseUrl()}/liquidate/preview`, {
      tabIds: selectedTabs.value,
      excludeTypes: [...excluded.value],
      minStackChaos: minStackChaos.value || 0,
      tier: tier.value,
      includeRawCurrency: includeRawCurrency.value,
    })
  } catch (e) {
    err.value = (e as Error).message
  } finally {
    loading.value = false
  }
}

function toggleTab(idx: number) {
  const s = new Set(selectedTabs.value)
  if (s.has(idx)) s.delete(idx); else s.add(idx)
  selectedTabs.value = [...s].sort((a, b) => a - b)
}

function toggleLine(type: string) {
  const s = new Set(excluded.value)
  if (s.has(type)) s.delete(type); else s.add(type)
  excluded.value = s
}

async function execute() {
  if (!preview.value || !preview.value.lines.length) return
  busy.value = true
  err.value = ''
  try {
    const r = await api<{ ok: boolean; message: string }>('POST', `${baseUrl()}/liquidate`, {
      tabIds: selectedTabs.value,
      excludeTypes: [...excluded.value],
      minStackChaos: minStackChaos.value || 0,
      tier: tier.value,
      includeRawCurrency: includeRawCurrency.value,
    })
    toast(r.message, 'success', 6000)
    await loadHistory()
    await refreshPreview()
    emit('done')
  } catch (e) {
    err.value = (e as Error).message
    toast(err.value, 'error', 6000)
  } finally {
    busy.value = false
  }
}

const minutesLeft = (t: number) => Math.max(0, Math.ceil((t - Date.now()) / 60_000))

let pt = 0
watch([selectedTabs, tier, minStackChaos, includeRawCurrency, excluded], () => {
  clearTimeout(pt)
  pt = window.setTimeout(() => void refreshPreview(), 120)
}, { deep: true })

onMounted(async () => {
  await loadHistory()
  if (stashTabs.value.length) selectedTabs.value = [stashTabs.value[0].tabIndex]
})
</script>

<template>
  <div class="liq-backdrop" @click.self="emit('close')">
    <div class="liq-modal">
      <header class="liq-head">
        <h3>Bulk Stash Liquidation</h3>
        <button type="button" class="btn btn-small" @click="emit('close')">Close</button>
      </header>

      <div class="liq-body">
        <section class="liq-sec">
          <div class="liq-label">1. Select personal stash tabs (only these tabs are touched)</div>
          <div class="liq-chips">
            <button v-for="t in stashTabs" :key="t.id" type="button" class="btn btn-small"
              :class="{ 'wl-on': selectedTabs.includes(t.tabIndex) }" @click="toggleTab(t.tabIndex)">
              {{ t.name }}
            </button>
          </div>
          <div class="liq-opts">
            <label>Min stack value: <input v-model.number="minStackChaos" type="number" min="0" class="field liq-num"> c</label>
            <label class="liq-check">
              <input v-model="includeRawCurrency" type="checkbox">
              Include raw currency (Chaos, Divine, Mirror, Exalted, etc.)
            </label>
          </div>
        </section>

        <section class="liq-sec">
          <div class="liq-label">2. Choose payout speed &amp; rate</div>
          <div class="liq-tiers">
            <button v-for="t in tiers" :key="t.id" type="button" class="liq-tier"
              :class="{ active: tier === t.id }" @click="tier = t.id">
              <b>{{ t.label }}</b>
              <span class="liq-rate">{{ Math.round(t.rate * 100) }}%</span>
              <small>{{ t.maxMinutes === 0 ? 'Immediate' : `${t.minMinutes}–${t.maxMinutes} min` }}</small>
            </button>
          </div>
        </section>

        <section class="liq-sec">
          <div class="liq-label">3. Preview manifest</div>
          <div v-if="err" class="liq-err">{{ err }}</div>
          <div v-if="loading" class="wl-dim">Calculating…</div>
          <div v-else-if="!preview || !preview.lines.length" class="wl-dim">No eligible Faustus-priced stackables in the selected tab(s).</div>
          <template v-else>
            <div class="liq-table-wrap">
              <table class="wl-table">
                <thead><tr><th /><th>Item</th><th>Category</th><th class="num">Qty</th><th class="num">Each</th><th class="num">Gross</th></tr></thead>
                <tbody>
                  <tr v-for="l in preview.lines" :key="l.type" class="wl-row">
                    <td><input type="checkbox" :checked="!excluded.has(l.type)" @change="toggleLine(l.type)"></td>
                    <td>{{ l.name }}</td>
                    <td class="wl-dim">{{ l.category }}</td>
                    <td class="num">{{ l.qty.toLocaleString() }}</td>
                    <td class="num wl-dim">{{ l.eachChaos.toFixed(2) }}c</td>
                    <td class="num">{{ Math.round(l.grossChaos).toLocaleString() }}c</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="liq-summary">
              <div>Gross Faustus value: <b>{{ Math.round(preview.grossChaos).toLocaleString() }}c</b></div>
              <div>Rate: <b>{{ Math.round(preview.tier.rate * 100) }}%</b> ({{ preview.tier.label }})</div>
              <div class="liq-net">Net payout: <b>{{ preview.payoutText }}</b> ({{ preview.netChaos.toLocaleString() }}c)</div>
              <button type="button" class="btn btn-brown" :disabled="busy || preview.netChaos < 1" @click="execute">
                {{ busy ? 'Processing…' : `${preview.tier.id === 'instant' ? 'Liquidate now' : 'Consign items'} for ${preview.payoutText}` }}
              </button>
            </div>
          </template>
        </section>

        <section v-if="history.length" class="liq-sec">
          <div class="liq-label">Active consignments &amp; recent payouts</div>
          <table class="wl-table">
            <tbody>
              <tr v-for="h in history.slice(0, 8)" :key="h.id">
                <td class="wl-dim">{{ new Date(h.createdAt).toLocaleTimeString() }}</td>
                <td>{{ h.tier }} ({{ Math.round(h.rate * 100) }}%)</td>
                <td>{{ h.items.length }} types</td>
                <td class="num">{{ Math.round(h.netChaos).toLocaleString() }}c</td>
                <td :class="h.status === 'paid' ? 'wl-up' : 'liq-pending'">
                  {{ h.status === 'paid' ? 'Paid to Earnings' : `Pending (~${minutesLeft(h.dueAt)}m)` }}
                </td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
    </div>
  </div>
</template>

<style>
.liq-backdrop { position: fixed; inset: 0; z-index: 900; background: rgba(0, 0, 0, 0.72); display: grid; place-items: center; padding: 16px; }
.liq-modal { width: min(860px, 100%); max-height: 90vh; display: flex; flex-direction: column; border: 1px solid #6b5a3a; background: #120f0b; box-shadow: 0 12px 40px #000; }
.liq-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; background: linear-gradient(180deg, #3a2c16, #1a130a); border-bottom: 1px solid #6b5a3a; }
.liq-head h3 { margin: 0; color: #f0d799; font: 400 20px var(--font-caps); }
.liq-body { padding: 12px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; }
.liq-sec { display: flex; flex-direction: column; gap: 8px; }
.liq-label { font: 14px var(--font-caps); color: #c9a45a; }
.liq-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.liq-opts { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; font-size: 13px; color: var(--text); }
.liq-num { width: 70px; }
.liq-check { display: flex; align-items: center; gap: 6px; cursor: pointer; }
.liq-tiers { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
@media (max-width: 700px) { .liq-tiers { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.liq-tier { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 8px; background: #1b1712; border: 1px solid #3b3428; color: var(--text-light); cursor: pointer; }
.liq-tier.active { background: #3b2a0e; border-color: #c8a85c; color: #fff3cf; }
.liq-rate { font: 700 18px var(--font-title); color: #e8c77b; }
.liq-table-wrap { max-height: 220px; overflow-y: auto; border: 1px solid #2c2519; }
.liq-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 18px; padding: 10px 12px; background: rgba(35, 28, 18, 0.9); border-left: 3px solid #c8a85c; }
.liq-net { color: #f0d799; font-size: 15px; }
.liq-err { color: #e05555; font-size: 13px; }
.liq-pending { color: #c9a45a; }
</style>
