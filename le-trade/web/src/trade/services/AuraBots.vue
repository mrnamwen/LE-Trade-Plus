<script setup lang="ts">
// Aura and support bots (link, curse, MF culler): pick a role, see what each bot gives, rent it for 30 minutes. Paid at once from your stash in game (Chaos,
// else whole Divines with the change to Faustus's Earnings); the bot appears beside your character and follows you.
import { computed, ref } from 'vue'
import Price from './Price.vue'
import { formatUi, t } from '../../i18n/data'
import { act, auraName, minutesLeft, type Bot, type BotAuraDetail, type BotRole, type Svc } from './svc'

const props = defineProps<{ svc: Svc }>()
const emit = defineEmits<{ changed: [] }>()
const ROLE_LABEL: Record<BotRole, string> = { damage: 'Damage auras', defense: 'Defense auras', utility: 'Utility auras', link: 'Link', curse: 'Curses', mf: 'MF culler' }
const ROLE_HINT: Record<BotRole, string> = {
  damage: 'You kill faster.', defense: 'You survive harder maps.', utility: 'Faster, steadier, more mana.',
  link: 'Links its skill onto you, and runs its auras.', curse: 'Curses the monsters around it with Blasphemy.',
  mf: 'Culls your rare and unique kills: its Item Rarity and Quantity count where they beat yours.',
}

const role = ref<BotRole | 'all'>('all')
const busy = ref(false)
const shown = computed(() => props.svc.bots.filter(b => role.value === 'all' || b.role === role.value))
const mine = (b: Bot) => props.svc.myBots.some(m => m.botId === b.id)
function why(b: Bot): string | null {
  if (mine(b)) return 'With you'
  if (props.svc.myBots.length >= props.svc.maxBots) return `You have ${props.svc.maxBots} bots`
  return null
}
function effectBreakdownTitle(b: Bot): string {
  const e = b.auraEffectBreakdown
  if (!e) return formatUi('+{0}% Aura Effect', b.auraEffect)
  const parts: string[] = []
  if (e.tree) parts.push(formatUi('Tree +{0}%', e.tree))
  if (e.ascendancy) parts.push(formatUi('Ascendancy +{0}%', e.ascendancy))
  if (e.anoint) parts.push(formatUi('Anoint +{0}%', e.anoint))
  if (e.mastery) parts.push(formatUi('Mastery +{0}%', e.mastery))
  if (e.gear) parts.push(formatUi('Gear +{0}%', e.gear))
  if (e.clusters) parts.push(formatUi('Clusters +{0}%', e.clusters))
  return [formatUi('Average +{0}% aura effect (base +{1}%)', e.average, e.base), ...parts].join(' · ')
}
function auraTitle(a: BotAuraDetail): string {
  const parts = [formatUi('{0} — Gem level {1} (effective level {2}), +{3}% effect', a.name, a.gemLevel, a.effectiveLevel, a.totalAuraEffectPct)]
  if (a.supportEffectPct) parts.push(formatUi('Includes +{0}% from Generosity', a.supportEffectPct))
  if (a.perAuraEffectPct) parts.push(formatUi('Gem bonus +{0}%', a.perAuraEffectPct))
  return parts.join(' · ') + ` (${a.slot})`
}
const linkedTitle = (name: string, level: number, slot: string) => formatUi('{0} level {1} ({2}), linked to you', name, level, slot)
const curseTitle = (name: string, level: number, slot: string) => formatUi('{0} level {1} ({2}), applied by Blasphemy', name, level, slot)
async function rent(b: Bot) {
  busy.value = true
  try { if (await act('/bots', { botId: b.id })) emit('changed') } finally { busy.value = false }
}
</script>

<template>
  <div>
    <ol class="sv-steps">
      <li>Pick what you need: auras for damage, defense or utility, or a link, curse or MF culler bot.</li>
      <li>Rent it: paid at once from your stash in game.</li>
      <li>It appears beside you in full build gear and MTX, follows you and buffs you for {{ svc.botMinutes }} minutes.</li>
    </ol>

    <div class="sv-bar">
      <button type="button" class="sv-chip" :class="{ active: role === 'all' }" @click="role = 'all'">All</button>
      <button v-for="(label, r) in ROLE_LABEL" :key="r" type="button" class="sv-chip" :class="{ active: role === r }" :title="ROLE_HINT[r]" @click="role = r">{{ label }}</button>
      <span class="sv-note">{{ svc.botMinutes }} minutes each · at most {{ svc.maxBots }} at a time</span>
    </div>

    <div v-if="svc.myBots.length" class="ab-mine">
      <span class="ab-mine-title">Your bots</span>
      <span v-for="m in svc.myBots" :key="m.botId" class="ab-mine-bot">{{ m.name }} <span class="sv-muted">· {{ minutesLeft(m.until) }} min left</span></span>
    </div>

    <div class="sv-grid">
      <article v-for="b in shown" :key="b.id" class="sv-card">
        <div class="ab-head">
          <span class="ab-name">{{ b.name }}</span>
          <span class="ab-role" :class="b.role">{{ ROLE_LABEL[b.role] }}</span>
        </div>
        <div class="ab-what">{{ b.cls }} · {{ b.ascendancy }} · {{ t('Level') }} {{ b.level }} · <b>{{ b.stage }}</b></div>
        <ul v-if="b.links?.length || b.curses?.length || b.role === 'mf'" class="ab-gives ab-support">
          <li v-for="l in b.links" :key="l.id" :title="linkedTitle(l.name, l.gemLevel, l.slot)">{{ l.name }} <span class="ab-lvl">{{ formatUi('Lv {0}', l.gemLevel) }}</span></li>
          <li v-for="c in b.curses" :key="c.id" :title="curseTitle(c.name, c.gemLevel, c.slot)">{{ c.name }} <span class="ab-lvl">{{ formatUi('Lv {0}', c.gemLevel) }}</span></li>
          <li v-if="b.role === 'mf'" title="From its gear; counts on your rare and unique kills where it beats yours">{{ b.mf.iir }}% Item Rarity<template v-if="b.mf.iiq"> · {{ b.mf.iiq }}% Quantity</template></li>
        </ul>
        <ul v-if="b.auraDetails?.length" class="ab-gives">
          <li v-for="a in b.auraDetails" :key="a.id" :title="auraTitle(a)">
            {{ a.name }} <span class="ab-lvl">{{ formatUi('Lv {0}', a.effectiveLevel) }}</span>
          </li>
        </ul>
        <ul v-else-if="b.auras.length" class="ab-gives">
          <li v-for="a in b.auras" :key="a">{{ auraName(a) }}</li>
        </ul>
        <div v-if="b.ascendancyBonuses?.length" class="ab-bonuses">
          <span v-for="bonus in b.ascendancyBonuses" :key="bonus" class="ab-bonus">{{ bonus }}</span>
        </div>
        <div class="ab-facts">
          <span v-if="b.auras.length" :title="effectBreakdownTitle(b)">Aura effect <b>+{{ b.auraEffect }}%</b></span>
          <span v-if="b.build" :title="`${b.build.title} (${b.build.id})`">Build <b>{{ formatUi('{0} points', b.build.treeNodeCount) }}</b></span>
          <span v-if="b.mtx" :title="formatUi('{0} by {1} ({2} pieces)', b.mtx.title, b.mtx.author, b.mtx.pieceCount)">Cosmetics <b>{{ b.mtx.title }}</b></span>
        </div>
        <div class="ab-buy">
          <Price :amount="b.priceChaos" />
          <span class="sv-muted">for {{ svc.botMinutes }} min</span>
          <button type="button" class="sv-btn" :disabled="busy || !!why(b)" :title="why(b) ?? 'Rent this bot'" @click="rent(b)">{{ why(b) ?? 'Rent' }}</button>
        </div>
      </article>
    </div>
  </div>
</template>

<style>
.ab-mine { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 12px; margin-bottom: 12px; background: rgba(40, 70, 40, 0.25); border: 1px solid #4b6b3c; }
.ab-mine-title { font: 15px var(--font-caps); color: #a8d58f; }
.ab-mine-bot { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; color: var(--text-light); background: #1a1815; border: 1px solid #383024; }
.ab-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.ab-name { font: 17px var(--font-caps); color: #f0d799; }
.ab-role { padding: 1px 7px; font-size: 11px; border: 1px solid; white-space: nowrap; }
.ab-role.damage { color: #e07b5a; border-color: #7a3b28; }
.ab-role.defense { color: #8fb3d9; border-color: #34506e; }
.ab-role.utility { color: #a8d58f; border-color: #4b6b3c; }
.ab-role.link { color: #e6c67c; border-color: #6b5324; }
.ab-role.curse { color: #c08ee0; border-color: #5a3b6e; }
.ab-role.mf { color: #f0d799; border-color: #7a6a3c; }
.ab-support li { color: #e6c67c; background: rgba(65, 50, 20, 0.45); border-color: #6b5324; }
.ab-what { font-size: 12px; color: var(--text); }
.ab-what b { color: var(--text-light); font-weight: normal; }
.ab-gives { display: flex; flex-wrap: wrap; gap: 4px; margin: 0; padding: 0; list-style: none; }
.ab-gives li { padding: 2px 7px; font-size: 12px; color: #8888ff; background: rgba(20, 20, 40, 0.6); border: 1px solid #2c2c4c; }
.ab-lvl { font-size: 10px; color: #b5b5e8; margin-left: 2px; }
.ab-bonuses { display: flex; flex-wrap: wrap; gap: 4px; }
.ab-bonus { padding: 1px 7px; font-size: 11px; color: #e6c67c; background: rgba(65, 50, 20, 0.45); border: 1px solid #6b5324; }
.ab-facts { display: flex; gap: 10px; flex-wrap: wrap; font-size: 12px; color: #9c8a6c; }
.ab-facts b { color: var(--text-light); font-weight: normal; }
.ab-buy { display: flex; align-items: center; gap: 8px; padding-top: 8px; border-top: 1px solid #2c2418; }
.ab-buy .sv-btn { margin-left: auto; }
</style>
