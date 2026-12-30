# LE.trade Plus

A local, simulated league trade market for [LocalExile](https://github.com/LocalExile/LocalExile): search, buy and sell
on a Path of Exile 3.29 league market that runs on your own PC, in the browser and in game. LocalExile is not an
official Grinding Gear Games product, and neither is LE.trade Plus.

**LE.trade Plus** (`le-trade-plus`) is a maintained community continuation forked with permission from
[Woofeddd/LE-Trade](https://github.com/Woofeddd/LE-Trade) (`le-trade-bridge` v0.4.11).

## Credits

- **Woofeddd** — original creator of [LE.trade](https://github.com/Woofeddd/LE-Trade).
- **LootSloot ([marshmellion](https://github.com/marshmellion))** — original co-author.
- **[maoniufei](https://github.com/maoniufei)** — PR [#34](https://github.com/Woofeddd/LE-Trade/pull/34): Simplified Chinese localization, Unicode profile names, server readiness supervision, background unique fill, market-data cache, Faustus `ClientReady` spawn, and cluster jewel `toGiveSpec` fix.
- **[jienile297-lang](https://github.com/jienile297-lang)** — web UI Chinese translation ([PR #5](https://github.com/Woofeddd/LE-Trade/pull/5)).
- **[Ashon95](https://github.com/Ashon95)** — LocalExile 0.7.3-beta mod loading fix ([PR #15](https://github.com/Woofeddd/LE-Trade/pull/15)).
- **[Awakened PoE Trade](https://github.com/SnosMe/awakened-poe-trade)** (MIT, Alexander Drozdov) — Russian game names and mod lines.
- **Noto Sans SC Regular** — SIL Open Font License 1.1 (`OFL-NotoSansSC.txt`).

| | |
|---|---|
| **Mod** | `le-trade-plus` (LE.trade Plus) |
| **Release** | 0.6.8 |
| **Needs** | LocalExile `0.10.0-beta`, game client 3.29.3c or 3.29.3d |
| **Optional** | LECE (LocalExile Client Extender `>=1.9.0 <2.0.0`, built against `1.9.0`) for price check (Ctrl+D), price menu (F8), Live Search toasts/audio, and Merchant/Stash toolbars |
| **Incompatible with** | `le-trade-bridge` (disable/remove the original before enabling LE.trade Plus) |
| **Data migration** | Automatically copies `data/mods/le-trade-bridge/` to `data/mods/le-trade-plus/` once on first run (non-destructive) |
| **Internet** | none at runtime: everything runs locally |

> **Back up your LocalExile folder before installing**, and please report what you run into.

## Install

### Waypoint (recommended, with updates)

1. Open **Waypoint -> Mods -> Browse**.
2. Search for **LE.trade Plus** in the Community Catalogue, or add `github.com/mrnamwen/LE-Trade-Plus` under **"Another mod repository"**.
3. If you have the original **LE.trade Bridge** (`le-trade-bridge`) installed, disable or remove it first. Existing data in `data/mods/le-trade-bridge/` is copied automatically into `data/mods/le-trade-plus/` on first start (the original folder is left untouched).
4. Install **LE.trade Plus**. Waypoint installs the mod and, with LECE turned on, its client half (`le-trade-plus.Client.dll`), and offers updates when released.
5. Start the game. LE.trade Plus starts with it; open `http://localhost:3100/` or type `/letrade` in game chat.

### By hand

Download `le-trade-plus-<version>.zip` from the [releases](../../releases) and unpack it into
`Mods/Binaries/le-trade-plus/` of your LocalExile folder. (For LECE features, Waypoint installation is recommended.)

### Uninstall

Remove the mod in Waypoint (or delete `Mods/Binaries/le-trade-plus/`). To undo the client patch first, turn the
setting "Turn off the client's Trade Market rate limit" off and start the game once. Market data stays in `data/mods/le-trade-plus/`.

## What's new in 0.6.8

- **Campaign Town / Map / Visited Hideout Merchant Tab Sale Crash Fix**: fixed a native PoE `3.29.3c`/`3.29.3d` client crash (`0xC0000005`) when a Merchant Tab sale notice was delivered outside your own hideout (such as in campaign towns, visited hideouts, maps, or endgame towns before opening Manage Shop). `MerchantSales.Deliver` and four `MerchantShops` paths previously called `Game.SendTabChange` on trade tabs, which forced `S→C 0x00c8 (kind=2)` on unloaded tabs while the client's `TradeTabs` vector was empty (`S→C 0x0021` only sends `tradeTabs` in your own hideout), causing an unchecked null-base write at `tab * 0x68 + 0x28`. All five trade-tab update paths now use `MerchantSales.SendTradeTabChangeIfLoaded` (sending `S→C 0x00bf` only when `HasTabSent` is already true, matching LocalExile's `VendorsFeature.NotifyAsyncTradeOwnerSale`), and `MerchantSales.Deliver` waits for `ClientReady` so live Faustus sale popups (`0x02ad` / `0x02ae`) now work safely across campaign towns, maps, and hideouts.
- **Demigod's Immortality & Native Unique Name Fix**: fixed `Demigod's Immortality` (`Golden Visage`) failing to list, autoprice, or sell in Merchant Tabs due to a trailing space in GGG's `client.db` `Words` table (`"Demigod's Immortality "`, row 1184). `MerchantShops.Describe` and `MerchantSales.NameOf` now trim `Rolls.NameOf`, and `catalog.ts` adds `normalizeUniqueName` / `findCatalogUnique` (trimming whitespace, normalizing typographic apostrophes, and matching case-insensitively) used by `fromGameItem`, `clipboard-parser.ts`, and `price-check.ts`. This also fixes canonical matching and pricing for the nine other uniques whose `Words.dat` names differ by typographic apostrophes or casing (`Jack, The Axe`, `Tasalio’s Sign`, `Replica Tasalio’s Sign`, `Ngamahu’s Sign`, `Veruso’s Battering Rams`, `Emperor’s Vigilance`, `Witchhunter’s Judgment`, `Mercenary’s Lot`, and `Leadership’s Price`).

## What's new in 0.6.7

- **Mercenary Warrant In-Game Market Crash Fix**: fixed a native PoE `3.29.3d` client crash (`0xC0000005` at `exe_rva=0x248000F`, null `Words*` dereference at `+0x30`) when searching for Mercenary Warrants in the in-game Trade Market panel. `SpecItems.BuildMercenaryWarrant` now uses LocalExile's `MercenaryTables.RollIdentity` to guarantee wire-valid Wordlist 13/14 name hashes, `MercenaryFlavourText` hashes, and valid skills/supports, validates all spec-supplied hashes (automatically healing existing `le-trade.db` listings without a wipe), uses a deterministic per-listing seed so Market previews match Faustus purchases, preserves exact warrant identity hashes for player-listed warrants in `MerchantShops.Describe`, and excludes the unfinished empty-skill `Bladereach` build from `mercenary.json`.

## What's new in 0.6.6

- **LocalExile `0.10.0-beta` Load Fix**: removed direct references to `Player.NpcDialogueRevision` (added after `v0.10.0-beta`), which caused `MissingFieldException: Field not found: 'Player.NpcDialogueRevision'` on `0.10.0-beta` when loading `0.6.5`. `OnNpcOptionPicked` now uses `Game.ClearNpcDialogueState(player)` (present in both `0.10.0-beta` and `main`). Release archives are built strictly against the `v0.10.0-beta` tag. Includes all fixes and features from `0.6.5`.

## What's new in 0.6.5

- **Faustus Buying & Dialogue Fix**: fixed `MarketPurchases.Open()` to set `player.TalkingTo`, `player.NpcWindowOpen`, and clear `player.NpcListReturn` under `player.Npcs` (fixing silent no-op purchases after LocalExile's `ActiveNpcShop` checkout binding change). Hooked `GameEvents.NpcOptionPicked` ahead of LocalExile's core `Vendors` module so clicking **Faustus → Purchase Items** in the Market Hideout opens the seller's tabs instead of closing the dialogue, and added an in-flight guard against overlapping `Open()` calls.
- **Valdo / Voidmap Merchant Error Fix**: fixed `System.OverflowException` in `SpecItems.cs` caused by `IntOrNull("HASH32")` on 404/681 Valdo reward uniques whose `Words.HASH32` exceeds `Int32.MaxValue` (now uses `FoilRewards`-equivalent unique lookup with `UIntOrNull("HASH32")` fallback). Added deterministic fallback areas for `"Twisted Nexus"`, preserved `NameWords` and `Explicit` section for Rare `Unmodifiable` bases (`MapKeyReliquary`), rolled `MapSupporterAdditionalModifiers` extra affixes with readable mod descriptions and `tier: 0`, stopped `applySpecials` from mutating maps/warrants/beasts/idols/misc, and wrapped `SpecItems.Build` calls in `try/catch` so a single bad spec can never fail an entire merchant tab or Market fetch.
- **Server Orphan, Legacy Conflict & WAL Bloat Fix**: unconditionally stops any orphaned legacy `le-trade-bridge` server on startup, ties the Node server to `LE_GATEWAY_PID` on Linux/macOS with clean `PRAGMA wal_checkpoint(TRUNCATE)` shutdown (plus a one-time `ProcessExit` hook), probes port availability **before** opening SQLite (exit code `98` on `EADDRINUSE` so zero WAL pages are appended on conflict), and upgrades the supervisor probe to verify `/api/le/health` (`ok`, `pid`, `modId`) with exponential backoff on rapid exits.
- **Itemized Beast Trading**: added end-to-end trading for all 51 capturable red beasts (`Imprinted Bestiary Orb` / `Metadata/Items/Currency/CurrencyItemisedCapturedMonster`) via LocalExile's `Bestiary` module (`BestiaryItemise.Imprint`), complete with extracted `beasts.json` recipes, trade category (`monster.beast`), search, valuation, Merchant Tab `Describe`/Autoprice, and Ctrl+D price-checking.
- **Ctrl+D Price Check Reliability & RU/ZH Clipboard Support**: fixed permanent `_copyUntil` deadlock when `Frame()` pauses/stalls, switched `SendCopy` to LECE 1.9.0 `SendSyntheticInput` (fixing Ctrl-release races; with Win32 `GetAsyncKeyState` fallback), scoped `MouseLeft` capture checks to the card rect so unrelated overlays (`MerchantTabBar`) don't prematurely close the card, and added Russian & Simplified Chinese header/rarity/flag parsing in both `PriceCheckWindow.IsItemText` and `clipboard-parser.ts`.

## What's new in 0.6.4

- Fixed Chinese stat filters on English and Russian trade searches. The picker and selected filters now use the active language. Changing the language also updates any explicit `?lang=` in the URL.
- Fixed Chinese text in stash tab purchase prompts, aura bot details and service messages when using another language.
- Expanded Simplified Chinese translations for Autoprice, Live Search, craft and wanted orders, bulk liquidation and jewel summaries. Updated the web and in-game market dictionaries. Thanks to [maoniufei](https://github.com/maoniufei) for [PR #1](https://github.com/mrnamwen/LE-Trade-Plus/pull/1).

## What's new in 0.6.3

- **Mirror Service** now lets you lock an offer across rotations and restarts. Select **Locked only** to find it again. Faustus opens additional tabs when your saved offers fill a shop.
- **Autoprice** now uses a [configurable estimate](#estimating-uniques-without-price-history) for race rewards such as Demigod's Stride when there is no league price or price floor. The starting estimate is two Mirrors. Reprice existing listings to apply the change.
- Autoprice switches to Divines or Chaos when rounding to whole Mirrors would change the value by more than 5%.

## What's new in 0.6.2

- Faustus now reserves more stock for every exchange category. Buying or selling Divines could previously leave unrelated items such as Breach Scarab of Resonant Cascade showing **No Stock**. Historical prices are unchanged.
- Fixed a rounding error that could block valid orders, including buying Divines at a base price of 357.5 Chaos.
- LocalExile limits direct ratios to 65,000 to 1. For very expensive items, exchange Chaos for Divines first. For very cheap items, exchange Divines for Chaos first. Reverse the steps when selling. Each trade has its own spread and gold fee.

## What's new in 0.6.1

- Fixed a 0.6.0 restart loop that could leave both the browser and in-game markets unreachable. `/letrade` now tells you when the market is still starting.
- Merchant Tab Autoprice now recognises the hidden Infused Engineer's Orb code and label. The LECE toolbar signs in with the active character before requesting batch prices.
- If the Autoprice menu entry is missing after an update, restart the game once more or use `/letrade autoprice unpriced` to price unpriced items across your visible Merchant Tabs.

## What's new in 0.6.0

- **Order a Craft & Wanted Buy Orders (real backends)**: replaced the WIP service stubs with SQLite-backed escrowed **Order a Craft** (pick a base, 1–4 target mods, Cost-to-Recreate materials + 15% fee, small default miss chance on harder crafts with optional **Insured** `+25%` → `0%` miss) and **Wanted Buy Orders** (item buy orders with optional 0–3 stat filters and Faustus bulk buy orders with live market sniping and expiry refunds).
- **Bulk Stash Liquidation ("TFT-style Bulk Sell")**: tab-scoped (`TakeFromTabs`) Faustus liquidation with four payout tiers — **Instant** (`85%`, immediate), **Standard** (`90%`, `2–5 min`), **Patient** (`94%`, `10–25 min`), and **Consignment** (`100%`, `30–45 min`). Raw currency is excluded by default with an explicit opt-in toggle.
- **Live Search ("Whoop") & Real-Time Alerts**: server-side SSE event stream (`/api/le/events/stream`) with Live Search dock, browser chime, one-click Travel, and **LECE `1.9.0`** in-game HUD toasts + embedded `whoop.ogg` chime (`Ctrl+Shift+T` travels to the latest match; never auto-travels). Also notifies on Craft Orders, Wanted Buy Orders, Liquidations, and Merchant Tab sales.
- **3.29 Tradeables & Jewel Summaries**: real extracted data for **Valdo Maps** (rewards, foil finishes, void warnings & pricing discount), **Mercenary Warrants** (`Mercenary` mod dependency), and **auto-detected Atlas Idols** (player-owned Idols always parse/price-check/sell; simulated market Idol listings activate automatically when the `idols` mod is detected — no config toggle). Added **Timeless Jewel** and **Cluster Jewel** summaries on both web tooltips and the Ctrl+D overlay card.
- **One-Click Batch Autoprice & LECE `1.9.0` MCM Integration**: Merchant Tab `Autoprice Unpriced` / `Reprice Tab` toolbar in both web UI and LECE (`Ctrl+Shift+P`), plus `/letrade autoprice [unpriced|all] [pct]`, `Liquidate Tab...` Stash toolbar, Pause → Mods live settings hot-reload, and keybind migration to `Keybinds.Register`.
- **i18n**: added Simplified Chinese (`zh`) and Russian (`ru`) translations for all new `0.6.0` UI labels.

## What's new in 0.5.1

- **Demigod & duplicate-name base selling / Autoprice / Price Check**: fixed `fromGameItem`, `clipboard-parser.ts` (`findBase`), and `toGiveSpec` so all 9 Demigod uniques (including the 7 unique-only `/Demigod/` bases missing from `bases.json`) and all 36 duplicate-name base IDs (`Ring13`/`Ring14` Two-Stone Rings, `BootsAtlas2`/`3` Two-Toned Boots, `QuiverNew*` Arrow Quivers, Shadowed Rings, Talismans, Tinctures — including 18 uniques like `Call of the Brotherhood`, `Berek's Grip`/`Pass`, `Hyrri's Bite`/`Demise`, `Rigwald's Crest`/`Quills`, `Precursor's Emblem`) can be listed, autopriced, valued in Wealth, and price-checked with Ctrl+D.

## What's new in 0.5.0 (over upstream 0.4.11)

- **Separate mod identity (`le-trade-plus`)** with `incompatibleWith: ["le-trade-bridge"]` and one-time non-destructive migration from `data/mods/le-trade-bridge/`.
- **LocalExile `0.10.0-beta` compatibility** & LECE `1.9.0` SDK build.
- **Gated Simplified Chinese localization (PR #34)**: new `In-game language` setting (`auto` / `en` / `zh`, default `auto` following the game client's active language). English clients stay pure English; Chinese clients get embedded Noto Sans SC rendering and localized overlays/market labels (with fixed `词缀`/`最小` column headers).
- **Server supervision & background unique fill (PR #34)** + Unicode profile names + static market-data caching.
- **Bug fixes (GitHub #40, #41 & Discord thread triage)**:
  - **Faustus in Market Hideout (#41)**: spawns Faustus on `ClientReady` (with fallback placement beside the buyer if the layout omits him) and grants transient `CanSeeFaustusInHideout` quest flag in the Market Hideout and visited seller hideouts.
  - **Cluster Jewel themes (#40)**: fixed 0-based vs 1-based `PassiveTreeExpansionSkills` row conversion in both `toGiveSpec` (+1) and `fromGameItem` (-1), plus all 97 cluster jewels in `standard-mirrors.json`.
  - **Unique Cluster Jewel enchants**: strips normal cluster enchantments auto-injected by `ItemCrafter.Build` on unique cluster jewels (`Voices`, `Megalomaniac`, etc.).
  - **Timeless / Legion Jewels**: indexes conqueror + displayed seed (`times_twenty` included for Eternal Empire) as `explicit.pseudo_timeless_jewel_<conqueror>`, fixes `Mazcotl` -> `Ahuana`, and adds general template fallback for unmapped single-line stats in `renderMod`.
  - **Foulborn Uniques**: filters out `IsAlternateArt = 1` rows (fixing `Rathpith Globe`), maps additional `MutatedUnique*` mods (double-prefix & typo normalization, 37 mods added), and rolls Foulborn copies in initial market stock (`listUniques` / `listUniquesAsync`) using `generation.foulbornChance`.
  - **Autoprice & Multi-base Uniques**: populates `item.variant` (fixing `Forbidden Flame` / `Forbidden Flesh` autopriced at ~11c instead of multi-divine) and supports Skill/Support Gems in `fromGameItem`; matches multi-base uniques (`Combat Focus`, `Grand Spectrum`, `Precursor's Emblem`, etc.) by both name and base type across `SpecItems.cs`, `game-item.ts`, and `item-json.ts` with exact `world.db` jewel icons.
  - **Misc items**: adds Day-1 ramp & low-ilvl scaling for `Expedition Logbook` and adds `SanctumSpecialRelic2` / `SanctumSpecialRelic3`.

## What it does

### Trade site (`http://localhost:3100/`, in game `/letrade`)

- Search modelled on the official trade site: item and base search, every stat, pseudo sums, weapon, armour, socket,
  requirement, map, gem and misc filters, stat groups (and, not, if, count, weight), sorting.
- **Buy** puts the item straight into the game.
- Inventory and stash viewer: list an item for sale, equip and unequip by click or drag.
- Price history per item kind, market news, a **Wealth** page (your net worth with history), market chat and sign-in
  with your LocalExile account, and a **Price Lab** that shows how a price comes about.
- **Services:** rent bots, hand in items or bulk currency to Wanted requests, take crafting jobs with a deadline,
  and kill bosses for clients (bring your own key).
- **Mirror Service:** mirror-tier rares from simulated mirror shops, with fee, filters and "Copy for PoB".
  Every four hours, shops draw 12 crafts from 20 templates and 12 items from 848 imported Standard listings.
  Choose **Lock** to keep an exact offer across rotations and restarts. **Locked only** shows your picks.
  Locks are saved per league and LocalExile account (per profile in simulated mode). Fees and AFK status still
  change. Unlocking a past offer removes it immediately, while current stock stays until the next rotation.
- **Shop:** buy Normal, Premium, Quad and Merchant Stash Tabs for in-game currency.
- **Selling:** your own listings sell within a session: minutes at a fair price, hours when overpriced.

### In game

- **Trade Market panel** searches LE.trade; travel to the seller's hideout or the shared Market Hideout to buy.
- **Selling:** price items in Faustus's Merchant Tab; simulated buyers buy them, also while you are offline.
- **Faustus's Currency Exchange** at Path of Exile 3.29 prices for the league day.
- **Price check in the browser:** copy an item in the game (Ctrl+C) and paste it at `http://localhost:3100/overlay`.
- **Rentable bots** (up to 3 at once), **boss kills**, and **map sellers** in the Market Hideout.

### With LECE

- **Price check (Ctrl+D)** over an item: Fair Value, mods as filters, cheapest offers, price trend beside the mouse. Ctrl+Alt+D keeps it open.
- **Autoprice** as the first entry of Set Item Price (active from the next game start).
- **Price menu (F8):** price factors per item class or item, with a Rebuild market button.

### Estimating uniques without price history

When a unique has no league price or configured price floor, LE.trade checks whether the game's normal artwork
is a race reward. These prizes start at an estimated two Mirrors at the current league day's rate. Item rolls
and league modifiers can move the final price. Ordinary uniques keep their drop-weight estimate, even if an
alternate-art copy was a race prize.

To tune the estimate, edit `unpricedUnique` in the installed mod's `server/data/valuation.json` and restart the
server. Set `raceRewardMirrors` to the number of Mirrors for a typical prize, or to `0` to use drop weights for
all unpriced uniques. The weight calculation uses `baseChaos`, `weightExponent` and `missingWeight`, with the
existing `unpricedUniqueCapChaos` limit applied before phase scaling.

Autoprice uses whole Mirrors only when rounding changes the price by at most 5%. Otherwise it tries Divines
and then Chaos. Existing price notes stay in place until you reprice them.

## Commands

| Command | What it does |
|---|---|
| `/letrade` | opens LE.trade in the browser |
| `/letrade time` | the market's league day and time speed |
| `/letrade day <n> [fresh]` | jump to league day n; `fresh` builds the market for it from scratch |
| `/letrade speed <x>`, `pause`, `resume` | market time at x real time, stopped, running again |
| `/letrade rebuild` | the market built again at today's league day |
| `/letrade reset confirm` | a new league from day 1; wallets, inventory and own listings stay |

## Settings (Waypoint -> Mods -> LE.trade Plus)

- **In-game language:** `Auto (follow game client)` / `English` / `Simplified Chinese (简体中文)`.
- **Performance:** Low end / Normal / High end / Maximum / Custom.
- **Faustus Currency Exchange** (on), **Reachable on the LAN** (off), **Port** (3100).
- **Turn off the client's Trade Market rate limit** (on): see [the client patch](CLIENT-PATCH.md).

## Known limitations

- **LocalExile version:** targets `0.10.0-beta`.
- **One client patch:** "Turn off the client's Trade Market rate limit" changes 5 bytes of LocalExile's own client copy
  `Client/Game.patched.exe` ([details](CLIENT-PATCH.md)).
- **LECE features** (Ctrl+D, F8) need LECE and a Waypoint install.
- **Autoprice needs a second game start:** the client half writes the Autoprice table overrides into
  `Client/Mods/le-trade-plus/files/data/` at game start, so the entry appears from the next start on.
- **Not tradeable:** Heist contracts, Heist gear, Heist objectives and the Mirrored Tablet.
- **Sign-in runs over plain HTTP:** use the LAN option only on a network you trust.

## Report a bug / suggest something

Open an [issue](../../issues). Please give the LE.trade Plus and LocalExile versions, what you did, what happened, and
the lines from `logs/live-gateway.log` or `data/mods/le-trade-plus/server.log`.

## Source & Releases

- `le-trade/server`: the LE.trade server (market simulation, trade API); `le-trade/web`: its web UI
- `le-trade/mod/le-trade-plus`: the LocalExile mod; `le-trade/mod/le-trade-client`: its LECE client half
- `le-trade/tools/autoprice-patch`: offline Autoprice table builder
- `mods.json` & `mods/le-trade-plus`: Waypoint & LocalExile Archives index entry
- `package.py` & `.github/workflows/release.yml`: cross-platform build, ZIP staging, and Archives validation

Each release is tagged `le-trade-plus-v<version>` and attaches `le-trade-plus-<version>.zip` (with `.sha256`).
