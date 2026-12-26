<script setup lang="ts">
// Crafting orders, both ways:
//  - "Craft for others": accept a job, craft it in game with your currency, hand in before the timer expires.
//  - "Order a craft": pick a real craftable base from your stash/inventory, choose 1-4 valid affixes/tiers from its
//    mod pool, get a live Cost-to-Recreate quote with optional +25% Insurance (0% miss chance), escrow & claim.
import { computed, reactive, ref, watch } from 'vue'
import { toast } from '../../shared/session'
import { trMod, trName } from '../../i18n/data'
import Price from './Price.vue'
import {
  act, fetchCraftOptions, minutesLeft, quoteCraftOrderApi,
  type Craft, type CraftOptionsResponse, type CraftOrderQuote, type CraftOrderRow, type Svc,
} from './svc'

const props = defineProps<{ svc: Svc }>()
const emit = defineEmits<{ changed: [] }>()
const mode = ref<'order' | 'take'>('take')

// ---- Order a craft ----
const bases = computed(() => props.svc.craftableBases ?? [])
const orders = computed<CraftOrderRow[]>(() => props.svc.craftOrders ?? [])
const selectedItemId = ref<number | null>(null)
const options = ref<CraftOptionsResponse | null>(null)
const targetIds = ref<string[]>(['', '', '', ''])
const modSearch = ref('')
const insured = ref(false)
const quote = ref<CraftOrderQuote | null>(null)
const quoteError = ref('')
const loadingOptions = ref(false)
const placing = ref(false)

watch(bases, list => {
  if (list.length && (selectedItemId.value == null || !list.some(b => b.itemId === selectedItemId.value))) {
    selectedItemId.value = list[0].itemId
  }
}, { immediate: true })

watch(selectedItemId, async id => {
  options.value = null
  quote.value = null
  quoteError.value = ''
  targetIds.value = ['', '', '', '']
  if (!id) return
  loadingOptions.value = true
  try {
    options.value = await fetchCraftOptions(id)
  } catch (e) {
    quoteError.value = (e as Error).message
  } finally {
    loadingOptions.value = false
  }
}, { immediate: true })

const filteredMods = computed(() => {
  const all = options.value?.options ?? []
  const q = modSearch.value.trim().toLowerCase()
  if (!q) return all.slice(0, 200)
  return all.filter(m =>
    m.label.toLowerCase().includes(q) ||
    m.name.toLowerCase().includes(q) ||
    (trMod(m.label) ?? '').toLowerCase().includes(q),
  ).slice(0, 200)
})

const pickedTargets = computed(() => targetIds.value.filter(Boolean).map(modId => ({ modId })))

let quoteTimer = 0
watch([selectedItemId, pickedTargets, insured], () => {
  clearTimeout(quoteTimer)
  quote.value = null
  quoteError.value = ''
  if (!selectedItemId.value || !pickedTargets.value.length) return
  quoteTimer = window.setTimeout(async () => {
    try {
      quote.value = await quoteCraftOrderApi(selectedItemId.value!, pickedTargets.value, insured.value)
    } catch (e) {
      quoteError.value = (e as Error).message
    }
  }, 150)
}, { deep: true })

async function placeOrder() {
  if (!selectedItemId.value || !pickedTargets.value.length) {
    toast('Pick a base and at least one target mod', 'error')
    return
  }
  placing.value = true
  try {
    const ok = await act('/craft-orders', { itemId: selectedItemId.value, targets: pickedTargets.value, insured: insured.value })
    if (ok) {
      targetIds.value = ['', '', '', '']
      quote.value = null
      emit('changed')
    }
  } finally {
    placing.value = false
  }
}

const cancelOrder = async (o: CraftOrderRow) => {
  placing.value = true
  try { if (await act(`/craft-orders/${o.id}/cancel`)) emit('changed') } finally { placing.value = false }
}
const claimOrder = async (o: CraftOrderRow) => {
  placing.value = true
  try { if (await act(`/craft-orders/${o.id}/claim`)) emit('changed') } finally { placing.value = false }
}

const STATUS_LABEL: Record<CraftOrderRow['status'], string> = {
  waiting: 'Waiting for a crafter',
  crafting: 'Being crafted',
  ready: 'Done — ready to claim!',
  missed: 'Missed — claim base back',
  cancelled_ready: 'Cancelled — claim base back',
  claimed: 'Delivered to stash',
}

// ---- Craft for others ----
const busy = ref(false)
const pick = reactive<Record<string, number>>({})
const accepted = computed(() => props.svc.crafts.filter(c => c.status === 'accepted'))
const open = computed(() => props.svc.crafts.filter(c => c.status !== 'accepted'))
async function run(path: string, body?: unknown) {
  busy.value = true
  try { if (await act(path, body)) emit('changed') } finally { busy.value = false }
}
const accept = (c: Craft) => run(`/crafts/${c.id}/accept`)
const handIn = (c: Craft) => run(`/crafts/${c.id}`, { itemId: pick[c.id] ?? c.candidates[0]?.itemId })
</script>

<template>
  <div>
    <div class="sv-bar">
      <button type="button" class="sv-chip" :class="{ active: mode === 'take' }" @click="mode = 'take'">Craft for others ({{ open.length }})</button>
      <button type="button" class="sv-chip" :class="{ active: mode === 'order' }" @click="mode = 'order'">Order a craft ({{ orders.length }})</button>
      <span class="sv-note">{{ mode === 'order' ? 'A crafter makes it for you' : 'You craft, the client pays' }}</span>
    </div>

    <template v-if="mode === 'order'">
      <ol class="sv-steps">
        <li>Pick a craftable base from your stash or inventory and choose 1–4 target mods.</li>
        <li>Pay the Cost-to-Recreate materials + 15% crafter fee (optional +25% insurance for 0% miss).</li>
        <li>Claim the finished item straight into your stash when done.</li>
      </ol>

      <div v-if="!bases.length" class="sv-empty">No craftable non-corrupted, non-unique bases found in your personal stash or inventory.</div>
      <form v-else class="co-form" @submit.prevent="placeOrder">
        <label class="co-wide">Base from your stash / inventory
          <select v-model.number="selectedItemId" class="sv-select">
            <option v-for="b in bases" :key="b.itemId" :value="b.itemId">
              {{ b.name }} (ilvl {{ b.ilvl }}{{ b.fracturedCount ? `, ${b.fracturedCount} frac` : '' }}{{ b.influences.length ? `, ${b.influences.join('/')}` : '' }}) — {{ b.where }}
            </option>
          </select>
        </label>
        <div v-if="options?.fracturedMods.length" class="co-frac">
          Locked fractured mod(s): {{ options.fracturedMods.map(m => m.text).join('; ') }}
        </div>
        <label class="co-wide">Filter mods
          <input v-model="modSearch" type="text" class="sv-input" placeholder="e.g. maximum Life, Movement Speed, Chaos Resistance...">
        </label>
        <div class="co-mods-grid">
          <label v-for="(_, i) in targetIds" :key="i">
            {{ i === 0 ? 'Target mod 1' : `Target mod ${i + 1} (optional)` }}
            <select v-model="targetIds[i]" class="sv-select">
              <option value="">(none)</option>
              <option v-for="m in filteredMods" :key="m.modId" :value="m.modId">
                [{{ m.kind === 'prefix' ? 'P' : 'S' }} T{{ m.tier }}] {{ trMod(m.label) ?? m.label }}
              </option>
            </select>
          </label>
        </div>

        <label class="sv-check co-insure">
          <input v-model="insured" type="checkbox">
          Insured (+25% cost → 0% miss chance, guaranteed result)
        </label>

        <div v-if="quoteError" class="sv-warn">{{ quoteError }}</div>
        <div v-else-if="loadingOptions" class="sv-muted">Loading mod pool…</div>
        <div v-if="quote" class="co-cost">
          <div>Materials (C2R): <Price :amount="quote.materialsChaos" /></div>
          <div>Crafter's fee (15%): <Price :amount="quote.feeChaos" /></div>
          <div v-if="quote.insuranceChaos > 0">Insurance (+25%): <Price :amount="quote.insuranceChaos" /></div>
          <div class="co-total">Total escrow: <Price :amount="quote.totalChaos" /></div>
          <div class="sv-muted">
            ETA ~{{ quote.estimatedMinutes }} min · Miss chance: <b :class="quote.missChance > 0 ? 'sv-warn' : 'sv-good'">{{ Math.round(quote.missChance * 100) }}%</b>
            <template v-if="quote.craftPath"> · {{ quote.craftPath }}</template>
          </div>
        </div>
        <button type="submit" class="sv-btn" :disabled="placing || !quote || !pickedTargets.length">
          {{ placing ? 'Placing…' : 'Place order' }}
        </button>
      </form>

      <h3 class="sv-h3">Your orders</h3>
      <div v-if="!orders.length" class="sv-empty">No craft orders placed yet.</div>
      <table v-else class="sv-table">
        <thead><tr><th>Base</th><th>Target mods</th><th>Total paid</th><th>Status</th><th /></tr></thead>
        <tbody>
          <tr v-for="o in orders" :key="o.id">
            <td>
              {{ trName(o.base.baseType) }} <span class="sv-muted">(ilvl {{ o.base.ilvl }})</span>
              <div v-if="o.insured" class="sv-good sv-small">Insured</div>
            </td>
            <td><ul class="sv-mods"><li v-for="m in o.targets" :key="m.modId">[{{ m.kind === 'prefix' ? 'P' : 'S' }} T{{ m.tier }}] {{ trMod(m.label) ?? m.label }}</li></ul></td>
            <td><Price :amount="o.totalChaos" /></td>
            <td :class="o.status === 'ready' || o.status === 'claimed' ? 'sv-good' : o.status === 'missed' ? 'sv-warn' : ''">
              {{ STATUS_LABEL[o.status] }}
              <div class="sv-muted">
                {{ o.crafter }}
                <template v-if="o.status === 'waiting' || o.status === 'crafting'"> · ~{{ minutesLeft(o.dueAt) }} min left</template>
              </div>
              <div v-if="o.note" class="sv-muted">{{ o.note }}</div>
            </td>
            <td>
              <button v-if="o.status === 'waiting'" type="button" class="sv-btn sec" :disabled="placing" @click="cancelOrder(o)">Cancel</button>
              <button v-else-if="o.status === 'ready' || o.status === 'missed' || o.status === 'cancelled_ready'" type="button" class="sv-btn" :disabled="placing" @click="claimOrder(o)">
                {{ o.status === 'ready' ? 'Claim item' : 'Claim base' }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </template>

    <template v-else>
      <ol class="sv-steps">
        <li>Take a job: the clock starts.</li>
        <li>Craft the item in game with your own currency.</li>
        <li>Hand it in before the time runs out and the client pays. Too late: nothing.</li>
      </ol>

      <template v-if="accepted.length">
        <h3 class="sv-h3">Your job</h3>
        <table class="sv-table">
          <tbody>
            <tr v-for="j in accepted" :key="j.id">
              <td>{{ j.base }} <span class="sv-muted">(ilvl {{ j.ilvl }})</span><div class="sv-muted">for {{ j.client }}</div></td>
              <td><ul class="sv-mods"><li v-for="m in j.mods" :key="m.trade">{{ m.text }}</li></ul></td>
              <td>reward <Price :amount="j.rewardChaos" /></td>
              <td class="sv-warn">{{ minutesLeft(j.due ?? 0) }} min left</td>
              <td>
                <select v-if="j.candidates.length > 1" v-model.number="pick[j.id]" class="sv-select">
                  <option v-for="c in j.candidates" :key="c.itemId" :value="c.itemId">{{ c.name }} ({{ c.where }})</option>
                </select>
                <span v-else-if="j.candidates.length" class="sv-muted">{{ j.candidates[0].name }} ({{ j.candidates[0].where }})</span>
                <span v-else class="sv-muted">no item reaches the target yet</span>
              </td>
              <td><button type="button" class="sv-btn" :disabled="busy || !j.candidates.length" @click="handIn(j)">Hand in</button></td>
            </tr>
          </tbody>
        </table>
        <h3 class="sv-h3">Open jobs</h3>
      </template>

      <div v-if="!open.length" class="sv-empty">No open jobs right now.</div>
      <div v-else class="sv-grid">
        <article v-for="j in open" :key="j.id" class="sv-card">
          <div class="co-head"><span class="co-base">{{ j.base }}</span><span class="sv-muted">{{ j.client }}</span></div>
          <div class="sv-muted">{{ trName(j.slot) }}, item level {{ j.ilvl }} or more useful. Target:</div>
          <ul class="sv-mods"><li v-for="m in j.mods" :key="m.trade">{{ m.text }}</li></ul>
          <div class="co-facts">
            <div><span class="sv-muted">Time once taken</span> {{ j.minutes }} min</div>
            <div v-if="j.status === 'failed'" class="sv-warn">You missed it before: take it again for a new try.</div>
          </div>
          <div class="ab-buy">
            <span class="sv-muted">Reward</span> <Price :amount="j.rewardChaos" />
            <button type="button" class="sv-btn" :disabled="busy || !!accepted.length" :title="accepted.length ? 'Finish your current job first' : 'Take this job'" @click="accept(j)">Take job</button>
          </div>
        </article>
      </div>
    </template>
  </div>
</template>

<style>
.co-form { display: flex; flex-direction: column; gap: 10px; padding: 12px; background: rgba(15, 14, 12, 0.7); border: 1px solid #5c4824; }
.co-form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #9c8a6c; }
.co-wide { width: 100%; }
.co-mods-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
@media (max-width: 760px) { .co-mods-grid { grid-template-columns: 1fr; } }
.co-frac { font-size: 12px; color: #a29162; }
.co-insure { flex-direction: row !important; align-items: center; color: var(--text) !important; font-size: 13px !important; }
.co-cost { display: flex; flex-direction: column; gap: 3px; padding: 8px 12px; font-size: 13px; color: var(--text); background: rgba(25, 22, 16, 0.8); border-left: 3px solid #b48a3e; }
.co-total { font-family: var(--font-caps); font-size: 16px; color: #f0d799; margin-top: 2px; }
.co-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.co-base { font: 16px var(--font-caps); color: #f0d799; }
.co-facts { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--text-light); }
.sv-small { font-size: 11px; }
</style>
