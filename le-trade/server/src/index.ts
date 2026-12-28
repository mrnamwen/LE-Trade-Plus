// LE.trade server. Env: PORT (3000), HOST (0.0.0.0 for LAN), LE_SEED, LE_DB, LE_RATES_FILE,
// LE_BRIDGE (simulated | localexile: purchases go into the game), LE_LOCALEXILE_DIR (the LocalExile folder),
// LE_MARKET_CONSOLE (1: open the Market console window on start; default: on with npm run dev, off otherwise).
// With --le-cli <command> it runs a dev command against a running server instead (src/dev/le-cli.ts).
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import cors from '@fastify/cors'
import Fastify from 'fastify'
import { registerCharacterWindow } from './api/character-window.ts'
import { registerLeApi } from './api/le.ts'
import { registerWebUi } from './api/web.ts'
import { LEAGUE, registerTradeApi } from './api/trade.ts'
import { SimulatedInventory } from './domain/bridge.ts'
import { selling } from './domain/data.ts'
import { Market } from './domain/market.ts'
import { Exchange } from './domain/exchange.ts'
import { RateSource } from './domain/rates.ts'
import { BridgeClient, EventFeed, GamePlayers, MerchantFeed, StashFeed, WaypointToolsGiver } from './domain/localexile.ts'
import { Services, rewardOf } from './domain/services.ts'
import { onBossJobEvent, registerServicesApi } from './api/services.ts'
import { EventBus } from './domain/event-bus.ts'
import { registerEventsStreamApi } from './api/events-stream.ts'
import { CraftOrders } from './domain/craft-orders.ts'
import { WantedOrders } from './domain/wanted-orders.ts'
import { LIQUIDATION_TIERS, Liquidations } from './domain/liquidation.ts'
import { LiveSearchEngine } from './domain/live-search.ts'
import { registerLiveSearchApi } from './api/live-search.ts'
import { registerShopApi } from './api/shop.ts'
import { registerAuth } from './api/auth.ts'
import { AuthSessions, GameAccounts } from './domain/auth.ts'
import { WealthTracker } from './domain/wealth.ts'
import { registerWealthApi } from './api/wealth.ts'
import { Chat } from './domain/chat.ts'
import { registerChatApi } from './api/chat.ts'
import { registerPriceLabApi } from './api/pricelab.ts'
import { jonathanOnFirstMirror } from './domain/jonathan.ts'
import { MirrorService } from './domain/mirror-service.ts'
import { DB_FILE } from './paths.ts'
import { runCli } from './dev/le-cli.ts'
import { openMarketConsole } from './dev/open-console.ts'

const cli = process.argv.indexOf('--le-cli')
if (cli >= 0) {
  try { await runCli(process.argv.slice(cli + 1)) } catch (e) { console.error(`error: ${(e as Error).message}`); await new Promise(r => setTimeout(r, 10_000)) }
  process.exit(0)
}

const LISTEN_PORT = Number(process.env.PORT ?? 3000)
const LISTEN_HOST = process.env.HOST ?? '0.0.0.0'

// Probe port availability BEFORE opening SQLite so EADDRINUSE conflicts never append uncheckpointed WAL pages.
await new Promise<void>((resolve, reject) => {
  const probe = net.createServer()
  probe.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[le-trade-plus] port ${LISTEN_PORT} on ${LISTEN_HOST} is already in use; exiting before opening SQLite`)
      process.exit(98)
    }
    reject(err)
  })
  probe.listen({ port: LISTEN_PORT, host: LISTEN_HOST, exclusive: true }, () => {
    probe.close(() => resolve())
  })
})

const app = Fastify({ logger: { level: 'info' }, maxParamLength: 1000 }) // fetch/:ids carries up to 10 ids
await app.register(cors, { origin: true })
app.get('/api/le/health', { logLevel: 'warn' }, async () => ({
  ok: true,
  pid: process.pid,
  modId: process.env.LE_MOD_ID ?? 'le-trade-plus',
  port: LISTEN_PORT,
}))

const db = new DatabaseSync(DB_FILE)
// WAL: the Market Stock is saved every tick (stock-store.ts); a commit then only appends to the log instead of rewriting
// pages and waiting for the disk twice. NORMAL is safe with WAL (a power cut loses at most the last commits).
// journal_size_limit: a phase change writes the whole stock in one commit; afterwards the log shrinks back to 8 MB.
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 8388608')
const bridge = new SimulatedInventory(db)
const rates = new RateSource()
await rates.refresh(m => app.log.info(m))
setInterval(() => void rates.refresh(m => app.log.info(m)), 3_600_000).unref()

const started = Date.now()
// LE_SEED pins the league roll; without it the league seed lives in the database (New League rolls a new one).
// background: the server answers at once; a big market fills while it serves (Market.filling, the site shows it).
const market = new Market(db, bridge, rates, process.env.LE_SEED ? Number(process.env.LE_SEED) : undefined, { background: true })
// Market time speed (the mod's setting, LE_CLOCK_SPEED: x real time, 0 = stopped). Applied when the setting changes;
// /letrade speed changes it for this market until the setting is changed again.
if (process.env.LE_CLOCK_SPEED !== undefined && market.metaGet('clockSetting') !== process.env.LE_CLOCK_SPEED) {
  const s = Number(process.env.LE_CLOCK_SPEED)
  if (Number.isFinite(s) && s >= 0) { market.setSpeed(s); market.metaSet('clockSetting', process.env.LE_CLOCK_SPEED) }
}
market.onEvent = e => console.log(`[market] ${e.label}: ${e.headline} (${Math.round((e.end - e.start) / 3_600_000)} h)`)
let mod: BridgeClient | null = null
let players: GamePlayers | null = null
let accounts: GameAccounts | null = null
// The Wealth page: net worth of each account (game) or Profile (simulated), recorded every minute.
const eventBus = new EventBus()
const wealth = new WealthTracker(db, market, bridge, rates, LEAGUE)
const services = new Services(db, market, rates)
const craftOrders = new CraftOrders(db, market, eventBus)
const wantedOrders = new WantedOrders(db, market, eventBus)
const liquidations = new Liquidations(db, eventBus)
const liveSearch = new LiveSearchEngine(db, market, eventBus)
market.onOfferAdded.push(offer => {
  liveSearch.onOffer(offer)
  wantedOrders.onOffer(offer)
})
market.onPlayerSale.push(sale => {
  eventBus.emit('merchant_sale', {
    itemName: sale.itemName,
    priceText: sale.priceText,
    buyer: sale.buyer,
  }, sale.account)
})
// Market chat, and Jonathan Rogers, who writes to a player the first time their worth reaches a Mirror.
const chat = new Chat(db)
wealth.onFirstMirror = r => { jonathanOnFirstMirror(chat, r); app.log.info(`wealth: ${r.owner} reached a Mirror, Jonathan Rogers wrote to ${r.character}`) }
if (process.env.LE_BRIDGE === 'localexile') {
  const dir = process.env.LE_LOCALEXILE_DIR ?? 'C:/Games/LocalExile 3.29.0/LocalExile'
  market.giver = new WaypointToolsGiver(dir)
  mod = new BridgeClient(dir)
  // Auto login: a browser on the machine a character plays from is that character.
  players = new GamePlayers(dir, mod)
  // Sign-in with the LocalExile account (its auth.db and characters.db, read-only).
  accounts = new GameAccounts(dir)
  const pong = await mod.ping()
  app.log.info(`le-trade-bridge: ${pong.ok ? `v${pong.data?.version}, in game: ${pong.data?.inGame.join(', ') || 'nobody'}` : pong.message}`)
  app.log.info(`purchases go into the game through waypoint-tools in ${dir} (${await market.giver.available() ? 'running' : 'not running now'})`)
  // Merchant Tab Listings (ASYNC-TRADE.md phase A): the mod's snapshots of each account's Merchant Tab.
  const feed = new MerchantFeed(dir, s => market.syncMerchantTab(s), keys => market.dropMerchantTabsExcept(keys), m => app.log.info(m))
  await feed.start()
  // The Wealth page: the mod's snapshots of each account's personal stash, inventory, gold and earnings.
  await new StashFeed(dir, s => wealth.setSnapshot(s), m => app.log.info(m)).start()
  // Services: the mod reports how each boss job ended (paid on the kill, or failed).
  new EventFeed(dir, e => {
    if (e.type !== 'bossjob') return
    const row = onBossJobEvent(services, e, () => wealth.allSnapshots())
    if (row) app.log.info(`boss job ${row.id} of ${row.owner}: ${row.status} (${row.note})`)
  }, m => app.log.info(m)).start()
  // Phase B: a simulated buyer's sale of a Merchant Tab Listing is carried out in the game first.
  const client = mod
  market.sellInGame = async (o, buyer) => {
    const r = await client.request<{ code?: string }>('sold', { account: o.game!.account, league: o.game!.league, itemId: o.game!.itemId, note: o.game!.note, price: o.price, buyer })
    app.log.info(`merchant tab sale of ${o.item.name} (${o.game!.character}): ${r.ok ? 'done' : r.message}`)
    return { ok: r.ok, message: r.message, code: r.data?.code ?? (r.message.startsWith('gone') ? 'gone' : undefined) }
  }
}
app.log.info(`market stock: ${market.offers.size} offers (${market.phase.label}) in ${Date.now() - started} ms${market.filling ? `, filling ${market.filling.total} more in the background` : ''}`)
setInterval(() => market.tick(), selling.tickSeconds * 1000).unref()
const payingLiquidations = new Set<string>()
setInterval(() => {
  const now = Date.now()
  try { craftOrders.tick(now) } catch (e) { app.log.warn(`craftOrders: ${(e as Error).message}`) }
  try { wantedOrders.tick(now, 5000) } catch (e) { app.log.warn(`wantedOrders: ${(e as Error).message}`) }
  if (mod) {
    for (const row of liquidations.duePending(now)) {
      if (payingLiquidations.has(row.id)) continue
      payingLiquidations.add(row.id)
      const payout = rewardOf(row.netChaos, rates.chaosPer('divine'))
      const payoutText = payout.map(p => `${p.amount} ${p.currency === 'divine' ? 'div' : 'c'}`).join(' + ') || `${row.netChaos} c`
      void mod.request('refund', {
        account: row.account, league: row.league, reward: payout,
        text: `Bulk liquidation (${LIQUIDATION_TIERS[row.tier].label}, ${Math.round(row.rate * 100)}%)`,
      }).then(res => {
        if (res.ok) liquidations.markPaid(row, payoutText, Date.now())
        else app.log.warn(`liquidation payout ${row.id} deferred: ${res.message}`)
      }).catch(err => app.log.warn(`liquidation payout ${row.id} failed: ${(err as Error).message}`))
        .finally(() => payingLiquidations.delete(row.id))
    }
  }
}, 5000).unref()
setInterval(() => { try { wealth.tick() } catch (e) { app.log.warn(`wealth: ${(e as Error).message}`) } }, 60_000).unref()
// Ctrl+C / stop: save the last seconds of the market and truncate WAL cleanly.
let shuttingDown = false
function shutdownAndExit(code = 0): void {
  if (shuttingDown) return
  shuttingDown = true
  try {
    market.save()
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
  } catch { /* best-effort shutdown */ }
  finally { process.exit(code) }
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => shutdownAndExit(0))

// Parent watchdog (Linux/macOS companion to Windows job objects): exit cleanly if the Gateway dies.
const gatewayPid = Number(process.env.LE_GATEWAY_PID ?? 0)
if (Number.isInteger(gatewayPid) && gatewayPid > 0 && gatewayPid !== process.pid) {
  setInterval(() => {
    try { process.kill(gatewayPid, 0) }
    catch (err: any) {
      if (err?.code === 'ESRCH') {
        app.log.info(`gateway pid ${gatewayPid} exited; shutting down cleanly`)
        shutdownAndExit(0)
      }
    }
  }, 3000).unref()
}

const exchange = new Exchange(rates, bridge)
// The browser can select the account itself, while Faustus always sends the buying character.
const mirrorAccounts = accounts?.available() ? accounts : null
const mirrorService = new MirrorService(db, market, bridge, rates, profile => {
  const account = mirrorAccounts?.account(profile)
  return account ? `account:${account.id}` : `profile:${profile.toLowerCase()}`
})
// Sign-in first: its hook guards the Profile routes registered below.
registerAuth(app, { accounts, sessions: new AuthSessions(db), players })
registerTradeApi(app, market, exchange)
registerLeApi(app, market, bridge, rates, exchange, mod, mirrorService)
registerCharacterWindow(app, market, bridge)
registerWealthApi(app, wealth, liquidations, market, rates, mod)
registerServicesApi(app, services, wealth, mod, craftOrders, wantedOrders, market)
registerEventsStreamApi(app, eventBus)
registerLiveSearchApi(app, liveSearch)
registerShopApi(app, wealth, market, rates, mod)
// Market chat: global channel and DMs between Profiles.
registerChatApi(app, chat)
registerPriceLabApi(app)
await registerWebUi(app, { dev: process.argv.includes('--web-dev') })
app.log.info(`trade UI at /trade/search/${LEAGUE}`)

// Start page: the trade search.
app.get('/', async (_req, reply) => reply.redirect(`/trade/search/${encodeURIComponent(LEAGUE)}`))

await app.listen({ port: LISTEN_PORT, host: LISTEN_HOST })
// The Market console: a window that shows the market simulation live (sales, buyers, prices).
if (process.env.LE_MARKET_CONSOLE === '1' || (process.env.LE_MARKET_CONSOLE === undefined && process.argv.includes('--web-dev'))) {
  try { app.log.info(openMarketConsole(LISTEN_PORT)) } catch (e) { app.log.warn(`market console: ${(e as Error).message}`) }
}
