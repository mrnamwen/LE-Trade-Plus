<script setup lang="ts">
// Live Search ("Whoop") & Real-Time Event Dock — connects via native EventSource to /api/le/events/stream.
// Plays a synthesized Web Audio API whoop chime on live_match, shows matched listings with one-click Travel to Hideout,
// and forwards Craft Order / Wanted Order / Liquidation / Merchant Sale completion toasts.
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../shared/api'
import { session, toast } from '../shared/session'

interface LiveWatcher {
  id: string; name: string; enabled: boolean; sound: boolean; inGameToast: boolean
  matchCount: number; lastMatchAt: number | null; createdAt: number
}
interface LiveMatch {
  searchId: string; searchName: string; offerId: string; itemName: string; baseType: string
  price: { amount: number; currency: string }; priceChaos: number; seller: string; indexedAt: number
}

const open = ref(false)
const watchers = ref<LiveWatcher[]>([])
const matches = ref<LiveMatch[]>([])
const connected = ref(false)
let es: EventSource | null = null

function playWhoop() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(520, ctx.currentTime)
    osc.frequency.exponentialRampToValueAtTime(1040, ctx.currentTime + 0.14)
    gain.gain.setValueAtTime(0.001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.03)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.36)
  } catch { /* autoplay blocked */ }
}

const baseUrl = () => `/api/le/profiles/${encodeURIComponent(session.profile)}/live-searches`

async function load() {
  if (!session.profile) { watchers.value = []; matches.value = []; return }
  try {
    const r = await api<{ searches: LiveWatcher[]; recent: LiveMatch[] }>('GET', baseUrl())
    watchers.value = r.searches ?? []
    matches.value = r.recent ?? []
  } catch { /* ignore */ }
}

function connect() {
  disconnect()
  if (!session.profile) return
  const src = new EventSource(`/api/le/events/stream?profile=${encodeURIComponent(session.profile)}`)
  es = src
  src.onopen = () => { connected.value = true }
  src.onerror = () => { connected.value = false }
  src.addEventListener('live_match', ev => {
    try {
      const env = JSON.parse((ev as MessageEvent).data) as { data: LiveMatch & { sound?: boolean } }
      const m = env.data
      matches.value.unshift(m)
      if (matches.value.length > 50) matches.value.length = 50
      const w = watchers.value.find(x => x.id === m.searchId)
      if (w) { w.matchCount++; w.lastMatchAt = Date.now() }
      if (m.sound !== false) playWhoop()
      toast(`[Live] ${m.searchName}: ${m.itemName} — ${m.price.amount} ${m.price.currency}`, 'success', 6000)
    } catch { /* ignore */ }
  })
  for (const kind of ['craft_order', 'wanted_order', 'liquidation', 'merchant_sale'] as const) {
    src.addEventListener(kind, ev => {
      try {
        const env = JSON.parse((ev as MessageEvent).data) as { data: { message?: string; itemName?: string; priceText?: string } }
        const msg = env.data.message || (env.data.itemName ? `Sold: ${env.data.itemName} (${env.data.priceText ?? ''})` : kind)
        toast(msg, 'info', 6000)
      } catch { /* ignore */ }
    })
  }
}

function disconnect() {
  if (es) { es.close(); es = null }
  connected.value = false
}

async function toggle(w: LiveWatcher, field: 'enabled' | 'sound' | 'inGameToast') {
  try {
    const r = await api<{ search: LiveWatcher }>('PATCH', `${baseUrl()}/${encodeURIComponent(w.id)}`, { [field]: !w[field] })
    const idx = watchers.value.findIndex(x => x.id === w.id)
    if (idx >= 0) watchers.value[idx] = r.search
  } catch (e) { toast((e as Error).message, 'error') }
}

async function remove(w: LiveWatcher) {
  try {
    await api('DELETE', `${baseUrl()}/${encodeURIComponent(w.id)}`)
    watchers.value = watchers.value.filter(x => x.id !== w.id)
  } catch (e) { toast((e as Error).message, 'error') }
}

async function travel(m: LiveMatch) {
  try {
    const r = await api<{ message?: string }>('POST', `/api/le/profiles/${encodeURIComponent(session.profile)}/travel`, { offerId: m.offerId })
    toast(r.message ?? 'Travelling to hideout…', 'success')
  } catch (e) { toast((e as Error).message, 'error') }
}

function refresh() { open.value = true; void load() }
defineExpose({ refresh })

onMounted(() => { void load(); connect() })
onBeforeUnmount(disconnect)
watch(() => session.profile, () => { void load(); connect() })
</script>

<template>
  <div v-if="session.profile" class="ls-dock" :class="{ expanded: open }">
    <button type="button" class="ls-toggle" @click="open = !open">
      <span class="ls-dot" :class="{ on: connected && watchers.some(w => w.enabled) }" />
      Live Search ({{ watchers.filter(w => w.enabled).length }})
      <span v-if="matches.length" class="ls-badge">{{ matches.length }}</span>
    </button>

    <div v-if="open" class="ls-panel">
      <div class="ls-col">
        <div class="ls-hdr">Active Watchers</div>
        <div v-if="!watchers.length" class="ls-empty">Use "Activate Live Search" on the search bar to watch new listings.</div>
        <div v-for="w in watchers" :key="w.id" class="ls-row">
          <div class="ls-name">
            <b>{{ w.name }}</b>
            <small>{{ w.matchCount }} hit{{ w.matchCount === 1 ? '' : 's' }}</small>
          </div>
          <div class="ls-actions">
            <button type="button" class="btn btn-small" :class="{ 'wl-on': w.enabled }" @click="toggle(w, 'enabled')">{{ w.enabled ? 'On' : 'Paused' }}</button>
            <button type="button" class="btn btn-small" :class="{ 'wl-on': w.sound }" title="Web sound" @click="toggle(w, 'sound')">{{ w.sound ? '🔔' : '🔕' }}</button>
            <button type="button" class="btn btn-small" :class="{ 'wl-on': w.inGameToast }" title="In-game toast" @click="toggle(w, 'inGameToast')">Toast</button>
            <button type="button" class="btn btn-small" @click="remove(w)">×</button>
          </div>
        </div>
      </div>

      <div class="ls-col">
        <div class="ls-hdr">Recent Matches</div>
        <div v-if="!matches.length" class="ls-empty">Waiting for matching offers…</div>
        <div v-for="m in matches.slice(0, 12)" :key="m.offerId + m.searchId" class="ls-match">
          <div>
            <b>{{ m.itemName }}</b> <span class="ls-price">{{ m.price.amount }} {{ m.price.currency }}</span>
            <div class="ls-sub">{{ m.searchName }} · {{ m.seller }}</div>
          </div>
          <button type="button" class="btn btn-small btn-brown" @click="travel(m)">Travel</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style>
.ls-dock { position: fixed; left: 16px; bottom: 12px; z-index: 650; }
.ls-toggle {
  display: flex; align-items: center; gap: 8px; padding: 6px 12px; cursor: pointer;
  background: #1b1712; border: 1px solid #6b5a3a; color: #f0d799; font: 14px var(--font-caps);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.7);
}
.ls-dot { width: 8px; height: 8px; border-radius: 50%; background: #666; }
.ls-dot.on { background: #4dc64d; box-shadow: 0 0 6px #4dc64d; }
.ls-badge { background: #8a5609; color: #fff; padding: 0 6px; border-radius: 8px; font-size: 11px; }
.ls-panel {
  margin-top: 6px; width: min(680px, calc(100vw - 32px)); max-height: 360px; overflow-y: auto;
  display: grid; grid-template-columns: 1fr 1fr; gap: 12px; padding: 10px 12px;
  background: #120f0b; border: 1px solid #6b5a3a; box-shadow: 0 8px 28px rgba(0, 0, 0, 0.85);
}
@media (max-width: 680px) { .ls-panel { grid-template-columns: 1fr; } }
.ls-hdr { font: 13px var(--font-caps); color: #c9a45a; margin-bottom: 6px; border-bottom: 1px solid #332a1d; padding-bottom: 3px; }
.ls-empty { font-size: 12px; color: #7f735e; font-style: italic; }
.ls-row, .ls-match { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 0; border-bottom: 1px solid #241f17; font-size: 12px; }
.ls-name { display: flex; flex-direction: column; min-width: 0; }
.ls-name small, .ls-sub { color: #8b7a5e; font-size: 11px; }
.ls-actions { display: flex; gap: 4px; flex: none; }
.ls-price { color: #e8c77b; margin-left: 6px; }
</style>
