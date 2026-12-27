<script setup lang="ts">
// Wanted board: sell to simulated buyers (items & bulk) AND post your own Wanted Buy Requests (escrowed Chaos/Divines).
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { api } from '../../shared/api'
import Price from './Price.vue'
import { act, minutesLeft, quoteWantedOrderApi, type Bulk, type Svc, type Wanted, type WantedOrderRow, type WantedQuote } from './svc'

const props = defineProps<{ svc: Svc }>()
const emit = defineEmits<{ changed: [] }>()
const kind = ref<'items' | 'bulk' | 'mine'>('items')
const canFillOnly = ref(false)
const busy = ref(false)
const pick = reactive<Record<string, number>>({})
const shownItems = computed(() => props.svc.wanted.filter(w => !canFillOnly.value || w.candidates.length)
  .sort((a, b) => Number(!!b.candidates.length) - Number(!!a.candidates.length) || b.payChaos - a.payChaos))
const shownBulk = computed(() => props.svc.bulk.filter(w => !canFillOnly.value || w.have > 0))
const myOrders = computed<WantedOrderRow[]>(() => props.svc.myWantedOrders ?? [])

async function run(path: string, body?: unknown, method: 'POST' | 'DELETE' = 'POST') {
  busy.value = true
  try { if (await act(path, body, method)) emit('changed') } finally { busy.value = false }
}
const sellItem = (w: Wanted) => run(`/wanted/${w.id}`, { itemId: pick[w.id] ?? w.candidates[0]?.itemId })
const sellBulk = (w: Bulk) => run(`/bulk/${w.id}`)

// ---- Post a Request panel ----
const showPost = ref(false)
const postKind = ref<'item' | 'bulk'>('item')
const postItem = reactive({ term: '', category: '', bidChaos: 50, hours: 6, stats: [{ id: '', min: '' }, { id: '', min: '' }, { id: '', min: '' }] })
const postBulk = reactive({ type: '', qty: 50, eachChaos: 2, hours: 6 })
const bulkOptions = ref<{ type: string; name: string; cat: string; eachChaos: number }[]>([])
const statOptions = ref<{ id: string; text: string }[]>([])
const statSearch = ref('')
const quote = ref<WantedQuote | null>(null)
const quoteErr = ref('')

onMounted(async () => {
  try {
    const d = await api<{ items: { type: string; name: string; cat: string; eachChaos: number }[] }>('GET', '/api/le/services/bulk-items')
    bulkOptions.value = d.items ?? []
  } catch { /* ignore */ }
  try {
    const s = await api<{ result: { id: string; entries: { id: string; text: string }[] }[] }>('GET', '/api/trade/data/stats')
    const flat: { id: string; text: string }[] = []
    for (const g of s.result ?? []) {
      if (g.id === 'explicit' || g.id === 'pseudo') for (const e of g.entries) flat.push({ id: e.id, text: e.text })
    }
    statOptions.value = flat
  } catch { /* ignore */ }
})

const filteredStats = computed(() => {
  const q = statSearch.value.trim().toLowerCase()
  const list = q ? statOptions.value.filter(s => s.text.toLowerCase().includes(q)) : statOptions.value
  return list.slice(0, 120)
})

function onBulkTypeInput() {
  const hit = bulkOptions.value.find(b => b.type === postBulk.type || b.name.toLowerCase() === postBulk.type.trim().toLowerCase())
  if (hit) {
    postBulk.type = hit.type
    postBulk.eachChaos = hit.eachChaos
  }
}

const itemQuery = () => {
  const activeStats = postItem.stats
    .filter(s => s.id)
    .map(s => ({ id: s.id, ...(s.min !== '' && Number.isFinite(Number(s.min)) ? { value: { min: Number(s.min) } } : {}) }))
  return {
    query: {
      ...(postItem.term.trim() ? { term: postItem.term.trim() } : {}),
      ...(postItem.category ? { filters: { type_filters: { filters: { category: { option: postItem.category } } } } } : {}),
      ...(activeStats.length ? { stats: [{ type: 'and', filters: activeStats }] } : {}),
    },
  }
}

let qt = 0
watch([showPost, postKind, postItem, postBulk], () => {
  if (!showPost.value) return
  clearTimeout(qt)
  quote.value = null
  quoteErr.value = ''
  qt = window.setTimeout(async () => {
    try {
      if (postKind.value === 'bulk') {
        if (!postBulk.type || !(postBulk.qty >= 1) || !(postBulk.eachChaos > 0)) return
        quote.value = await quoteWantedOrderApi({ kind: 'bulk', type: postBulk.type, qty: postBulk.qty, eachChaos: postBulk.eachChaos })
      } else {
        if (!(postItem.bidChaos >= 1)) return
        quote.value = await quoteWantedOrderApi({ kind: 'item', query: itemQuery(), bidChaos: postItem.bidChaos })
      }
    } catch (e) { quoteErr.value = (e as Error).message }
  }, 200)
}, { deep: true })

async function submitPost() {
  const body = postKind.value === 'bulk'
    ? { kind: 'bulk', type: postBulk.type, qty: postBulk.qty, eachChaos: postBulk.eachChaos, hours: postBulk.hours }
    : { kind: 'item', query: itemQuery(), bidChaos: postItem.bidChaos, hours: postItem.hours }
  busy.value = true
  try {
    if (await act('/wanted-orders', body)) {
      showPost.value = false
      kind.value = 'mine'
      emit('changed')
    }
  } finally { busy.value = false }
}

const claimOrder = (o: WantedOrderRow) => run(`/wanted-orders/${o.id}/claim`)
const cancelOrder = (o: WantedOrderRow) => run(`/wanted-orders/${o.id}`, undefined, 'DELETE')
const PACE_LABEL: Record<WantedQuote['pace'], string> = {
  instant: 'Instant / Very Fast',
  fast: 'Fast (~3-10 min)',
  normal: 'Normal (~15-30 min)',
  slow: 'Slow snipe',
  rare: 'Very unlikely',
}
const ORDER_STATUS_LABEL: Record<WantedOrderRow['status'], string> = {
  open: 'Open for offers',
  ready: 'Ready to claim',
  expired: 'Expired — claim refund',
  cancelled: 'Cancelled — claim refund',
  claimed: 'Claimed',
}
</script>

<template>
  <div>
    <ol class="sv-steps">
      <li>Fill a buyer's request directly from your stash or bag for instant Earnings.</li>
      <li>Or click <b>Post a request</b> to place an escrowed Buy Order for an item or bulk stack.</li>
      <li>Claim filled items and any Chaos savings directly into your stash &amp; Earnings.</li>
    </ol>

    <div class="sv-bar">
      <button type="button" class="sv-chip" :class="{ active: kind === 'items' }" @click="kind = 'items'">Items ({{ svc.wanted.length }})</button>
      <button type="button" class="sv-chip" :class="{ active: kind === 'bulk' }" @click="kind = 'bulk'">Bulk ({{ svc.bulk.length }})</button>
      <button type="button" class="sv-chip" :class="{ active: kind === 'mine' }" @click="kind = 'mine'">My requests ({{ myOrders.length }})</button>
      <label v-if="kind !== 'mine'" class="sv-check"><input v-model="canFillOnly" type="checkbox"> Only what I can sell now</label>
      <button type="button" class="sv-btn wb-post" @click="showPost = !showPost">{{ showPost ? 'Close form' : 'Post a request' }}</button>
    </div>

    <form v-if="showPost" class="wb-form" @submit.prevent="submitPost">
      <div class="sv-bar wb-kind-bar">
        <button type="button" class="sv-chip" :class="{ active: postKind === 'item' }" @click="postKind = 'item'">Item Buy Order</button>
        <button type="button" class="sv-chip" :class="{ active: postKind === 'bulk' }" @click="postKind = 'bulk'">Bulk Buy Order</button>
      </div>
      <div v-if="postKind === 'item'" class="wb-item-wrap">
        <div class="wb-fields">
          <label>Search text / item name
            <input v-model="postItem.term" type="text" class="sv-input" placeholder="e.g. Mageblood, Hubris Circlet, Cluster Jewel...">
          </label>
          <label>Category (optional)
            <select v-model="postItem.category" class="sv-select">
              <option value="">Any category</option>
              <option value="armour.chest">Body Armour</option>
              <option value="armour.helmet">Helmet</option>
              <option value="armour.gloves">Gloves</option>
              <option value="armour.boots">Boots</option>
              <option value="armour.shield">Shield</option>
              <option value="accessory.amulet">Amulet</option>
              <option value="accessory.ring">Ring</option>
              <option value="accessory.belt">Belt</option>
              <option value="weapon">Weapon</option>
              <option value="jewel">Jewel</option>
              <option value="flask">Flask</option>
              <option value="map">Map</option>
            </select>
          </label>
          <label>Max bid (Chaos)
            <input v-model.number="postItem.bidChaos" type="number" min="1" class="sv-input">
          </label>
          <label>Duration
            <select v-model.number="postItem.hours" class="sv-select">
              <option :value="2">2 hours</option>
              <option :value="6">6 hours</option>
              <option :value="24">24 hours</option>
            </select>
          </label>
        </div>
        <div class="wb-stats">
          <input v-model="statSearch" type="text" class="sv-input" placeholder="Filter optional mod requirements (e.g. maximum Life, Movement Speed)...">
          <div v-for="(sf, idx) in postItem.stats" :key="idx" class="wb-stat-row">
            <select v-model="sf.id" class="sv-select">
              <option value="">Optional mod {{ idx + 1 }}</option>
              <option v-for="so in filteredStats" :key="so.id" :value="so.id">{{ so.text }}</option>
            </select>
            <input v-model="sf.min" type="number" class="sv-input wb-stat-min" placeholder="Min">
          </div>
        </div>
      </div>
      <div v-else class="wb-fields">
        <label>Stackable item
          <input v-model="postBulk.type" type="text" class="sv-input" list="wb-bulk-list" placeholder="Search Faustus item (e.g. Divine Orb, Scarab...)" @change="onBulkTypeInput">
          <datalist id="wb-bulk-list">
            <option v-for="b in bulkOptions" :key="b.type" :value="b.type">{{ b.name }} ({{ b.eachChaos }}c)</option>
          </datalist>
        </label>
        <label>Quantity
          <input v-model.number="postBulk.qty" type="number" min="1" max="10000" class="sv-input">
        </label>
        <label>Price each (Chaos)
          <input v-model.number="postBulk.eachChaos" type="number" min="0.1" step="0.1" class="sv-input">
        </label>
        <label>Duration
          <select v-model.number="postBulk.hours" class="sv-select">
            <option :value="2">2 hours</option>
            <option :value="6">6 hours</option>
            <option :value="24">24 hours</option>
          </select>
        </label>
      </div>
      <div v-if="quoteErr" class="sv-warn">{{ quoteErr }}</div>
      <div v-if="quote" class="wb-quote">
        Escrow: <Price :amount="quote.bidChaos" /> · Market est: <Price :amount="quote.marketChaos" />
        · <b>{{ Math.round(quote.ratio * 100) }}%</b> ({{ PACE_LABEL[quote.pace] }})
      </div>
      <div>
        <button type="submit" class="sv-btn" :disabled="busy || !quote">{{ busy ? 'Posting…' : 'Escrow & Post Request' }}</button>
      </div>
    </form>

    <template v-if="kind === 'items'">
      <div v-if="!shownItems.length" class="sv-empty">Nothing you own matches a request right now.</div>
      <table v-else class="sv-table">
        <thead><tr><th>Wanted</th><th>Mods</th><th>Pays</th><th>Buyer</th><th>Ends in</th><th>Your item</th><th /></tr></thead>
        <tbody>
          <tr v-for="w in shownItems" :key="w.id" :class="{ dim: !w.candidates.length }">
            <td><b>{{ w.slot }}</b><div v-if="w.base" class="sv-muted">{{ w.base }}</div></td>
            <td><ul class="sv-mods"><li v-for="m in w.mods" :key="m.trade">{{ m.text }}</li></ul></td>
            <td><Price :amount="w.payChaos" /></td>
            <td>{{ w.buyer }}</td>
            <td class="sv-muted">{{ minutesLeft(w.expiresAt) }} min</td>
            <td>
              <select v-if="w.candidates.length > 1" v-model.number="pick[w.id]" class="sv-select">
                <option v-for="c in w.candidates" :key="c.itemId" :value="c.itemId">{{ c.name }} ({{ c.where }})</option>
              </select>
              <span v-else-if="w.candidates.length" class="sv-muted">{{ w.candidates[0].name }} ({{ w.candidates[0].where }})</span>
              <span v-else class="sv-muted">none matches</span>
            </td>
            <td>
              <button type="button" class="sv-btn" :disabled="busy || !w.candidates.length" @click="sellItem(w)">{{ w.candidates.length ? 'Hand in' : 'No match' }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </template>

    <template v-else-if="kind === 'bulk'">
      <div v-if="!shownBulk.length" class="sv-empty">You have none of the wanted bulk items.</div>
      <table v-else class="sv-table">
        <thead><tr><th>Wanted</th><th>Still wanted</th><th>Pays each</th><th>vs market</th><th>In your stash</th><th>Buyer</th><th>Ends in</th><th /></tr></thead>
        <tbody>
          <tr v-for="w in shownBulk" :key="w.id" :class="{ dim: !w.have }">
            <td><b>{{ w.what }}</b></td>
            <td>{{ w.amount.toLocaleString('en-US') }}</td>
            <td><Price :amount="w.eachChaos" /></td>
            <td :class="w.eachChaos >= w.marketEachChaos ? 'sv-good' : 'sv-warn'">{{ w.eachChaos >= w.marketEachChaos ? 'at market' : `${Math.round(100 * (1 - w.eachChaos / w.marketEachChaos))}% below` }}</td>
            <td>{{ w.have.toLocaleString('en-US') }}</td>
            <td>{{ w.buyer }}</td>
            <td class="sv-muted">{{ minutesLeft(w.expiresAt) }} min</td>
            <td>
              <button type="button" class="sv-btn" :disabled="busy || !w.have" @click="sellBulk(w)">
                {{ w.have ? `Hand in ${Math.min(w.have, w.amount)}` : 'None to sell' }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </template>

    <template v-else>
      <div v-if="!myOrders.length" class="sv-empty">You haven't posted any wanted requests yet.</div>
      <table v-else class="sv-table">
        <thead><tr><th>Request</th><th>Progress</th><th>Escrow / Spent</th><th>Status</th><th>Ends in</th><th /></tr></thead>
        <tbody>
          <tr v-for="o in myOrders" :key="o.id">
            <td>
              <b>{{ o.kind === 'bulk' ? `${o.qtyWanted} x ${o.spec.what}` : o.spec.summary }}</b>
              <div v-if="o.result" class="sv-muted">{{ o.result.name }} {{ o.result.baseType }}</div>
            </td>
            <td>{{ o.qtyFilled }} / {{ o.qtyWanted }}</td>
            <td><Price :amount="o.budgetChaos" /><div v-if="o.spentChaos > 0" class="sv-muted">spent {{ o.spentChaos }}c</div></td>
            <td :class="o.status === 'ready' || o.status === 'claimed' ? 'sv-good' : o.status === 'expired' ? 'sv-warn' : ''">
              {{ ORDER_STATUS_LABEL[o.status] }}
              <div v-if="o.note" class="sv-muted">{{ o.note }}</div>
            </td>
            <td class="sv-muted">{{ o.status === 'open' ? `${minutesLeft(o.expiresAt)} min` : '—' }}</td>
            <td>
              <button v-if="o.qtyFilled > o.qtyClaimed || (o.status === 'expired' && o.budgetChaos > o.spentChaos)" type="button" class="sv-btn" :disabled="busy" @click="claimOrder(o)">Claim</button>
              <button v-if="o.status === 'open'" type="button" class="sv-btn sec" :disabled="busy" @click="cancelOrder(o)">Cancel</button>
            </td>
          </tr>
        </tbody>
      </table>
    </template>
  </div>
</template>

<style>
.wb-post { margin-left: auto; }
.wb-form { display: flex; flex-direction: column; gap: 10px; padding: 12px; margin-bottom: 12px; background: rgba(15, 14, 12, 0.78); border: 1px solid #5c4824; }
.wb-kind-bar { margin-bottom: 0; padding: 4px 6px; }
.wb-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.wb-fields label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #9c8a6c; }
.wb-quote { font-size: 13px; color: var(--text-light); padding: 6px 10px; background: rgba(25, 22, 16, 0.8); border-left: 3px solid #b48a3e; }
.wb-item-wrap { display: flex; flex-direction: column; gap: 8px; }
.wb-stats { display: flex; flex-direction: column; gap: 6px; padding-top: 6px; border-top: 1px solid #2d251a; }
.wb-stat-row { display: grid; grid-template-columns: 1fr 90px; gap: 6px; }
.wb-stat-min { width: 90px; }
</style>
