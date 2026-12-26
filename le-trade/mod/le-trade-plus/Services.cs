using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using GameServer.Core.Protocol.Instance;
using GameServer.Modding;

namespace LeTrade.Bridge;

/// <summary>
/// LE.trade's Services in game: hand-ins for Wanted requests and crafting jobs (an item, or a stack amount, leaves the
/// personal stash or the main inventory), the rewards (Faustus's Merchant Tab Earnings, as a sale's price), and boss-kill
/// jobs (armed while the boss lives in the player's area; the kill pays, a death or leaving the area fails the job).
/// The stash and the bag change on the request thread (their own locks keep them consistent); what the client must see
/// goes out on that character's own tick.
/// </summary>
sealed class ServiceDesk(IModContext mod, MerchantSales sales, PriceNotes notes)
{
    readonly ConcurrentDictionary<string, ConcurrentQueue<Func<Player, Task>>> _later = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>An accepted boss job: the varieties whose kill fulfils it, the reward, and where its fight started.</summary>
    sealed class BossJob
    {
        public required string Id, Boss, Account, League;
        /// <summary>Varieties whose kill pays it, and those whose presence in the area starts the fight.</summary>
        public required HashSet<string> Varieties, Arm;
        /// <summary>The boss's arena (area ids): there the client counts as a party member (more monster life).</summary>
        public required HashSet<string> Areas;
        public required JsonNode? Reward;
        /// <summary>Uber: only a kill in an Uber run pays (the Uber pinnacles share the normal fights' monsters).
        /// KillAll: every kill variety must be dead (It That Was Tul and It That Was Esh).</summary>
        public bool Uber, KillAll;
        public InstanceState? Armed;
    }
    readonly Lock _bossLock = new();
    readonly Dictionary<string, BossJob> _boss = new(StringComparer.Ordinal);
    /// <summary>Jobs that ended here: a later sync from LE.trade (which may not have read the event yet) does not bring them back.</summary>
    readonly HashSet<string> _ended = new(StringComparer.Ordinal);
    readonly ConcurrentDictionary<string, long> _lastLook = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>The character of the account in game now (not a bot).</summary>
    internal static Player? Online(string account) => Program.InGame.Keys.FirstOrDefault(p => p.HasClient && !p.Closed
        && string.Equals(p.Character.Account ?? CharacterName(p), account, StringComparison.OrdinalIgnoreCase));

    internal void Later(Player player, Func<Player, Task> send) =>
        _later.GetOrAdd(CharacterName(player), _ => new()).Enqueue(send);

    /// <summary>The "handin" request: <c>{account, league, itemId | type + amount, reward: [{currency, amount}], text}</c>.
    /// The item (or that many of the type) leaves the player's stash or bag and the reward goes to the Earnings.</summary>
    public (bool Ok, string Message) HandIn(JsonObject request)
    {
        string account = (string?)request["account"] ?? "", league = (string?)request["league"] ?? "", text = (string?)request["text"] ?? "Service reward";
        if (account.Length == 0) return (false, "account is required");
        if (Online(account) is not { } player) return (false, "Log in with a character of that account first: the hand-in happens in game.");
        var (pay, error) = sales.PrepareReward(account, league, request["reward"], text);
        if (pay is null) return (false, error!);

        if ((uint?)request["itemId"] is uint itemId)
        {
            var stash = PersonalStashOf(player);
            if (stash.Find(itemId) is (int tab, _))
            {
                if (stash.Take(tab, itemId) is null) return (false, "gone: the item could not be taken from your stash");
                Later(player, p => SendTabChange(p, stash, tab, [itemId], [], $"le-trade-plus: item {itemId} handed in from stash tab {tab}"));
            }
            else
            {
                var bag = ItemsOf(player);
                if (bag.Remove(PlayerInventories.MainInventory, itemId) is null) return (false, "gone: the item is no longer in your stash or inventory");
                Later(player, p => Send(p, InstanceItems.InventoryChange(PlayerInventories.InventoryId(PlayerInventories.MainInventory),
                    bag.NextRevision(PlayerInventories.MainInventory), [itemId], []), $"0x00bf inventory: item {itemId} handed in"));
            }
        }
        else if ((string?)request["type"] is { } type && (int?)request["amount"] is int amount && amount > 0)
        {
            string? metadata = type.StartsWith("Metadata/", StringComparison.Ordinal) ? type : notes.MetadataOf(type);
            if (metadata is null) return (false, $"unknown item {type}");
            if (!TakeFromStash(player, InstanceEntities.ObjectTypeHash(metadata), amount, $"{amount} x {type} handed in"))
                return (false, $"Your stash holds fewer than {amount} of it.");
        }
        else return (false, "itemId, or type and amount, is required");

        pay();
        return (true, text);
    }

    /// <summary>Takes an amount of an item type from the personal stash (smallest stacks first); the client sees the tabs
    /// change on its next town/hideout tick. False (nothing taken) when the stash holds fewer.</summary>
    internal bool TakeFromStash(Player player, uint typeHash, int amount, string why)
    {
        var stash = PersonalStashOf(player);
        if (stash.Pay(typeHash, amount) is not { } paid) return false;
        Later(player, async p =>
        {
            foreach (var (tab, change) in paid.Tabs)
                await SendTabChange(p, stash, tab, change.Removed, change.Changed, $"le-trade-plus: {why}, stash tab {tab}");
        });
        return true;
    }

    /// <summary>Strict tab-scoped bulk removal for Liquidation. Pre-verifies EVERY requested item strictly inside
    /// <paramref name="allowedTabs"/> before performing any mutation, so unselected tabs (e.g. Currency/Essence tabs) are
    /// NEVER touched. Returns per-tab changes, or null with a failure reason without changing anything.</summary>
    internal (bool Ok, string Message) TakeFromTabs(Player player, HashSet<int> allowedTabs, List<(uint TypeHash, int Amount, string Name)> wants, string why)
    {
        var stash = PersonalStashOf(player);
        // Pass 1 (read-only): verify every requested type has sufficient count strictly inside allowedTabs.
        foreach (var (typeHash, amount, name) in wants)
        {
            if (amount <= 0) continue;
            long have = 0;
            foreach (int tab in allowedTabs)
            {
                if (tab < 0 || tab >= stash.Count) continue;
                var (_, items) = stash.Inventory(tab);
                foreach (var it in items)
                    if (it.Item.TypeHash == typeHash) have += Math.Max(1, (int)it.Item.StackSize);
            }
            if (have < amount)
                return (false, $"Selected tabs hold only {have} x {name} (need {amount}). Nothing was taken.");
        }

        // Pass 2: remove exact counts strictly from allowedTabs (smallest stacks first).
        var tabChanges = new Dictionary<int, (List<uint> Removed, List<InventoryItem> Changed)>();
        foreach (var (typeHash, amount, _) in wants)
        {
            int left = amount;
            var candidates = new List<(int Tab, InventoryItem Placed)>();
            foreach (int tab in allowedTabs.OrderBy(t => t))
            {
                if (tab < 0 || tab >= stash.Count) continue;
                var (_, items) = stash.Inventory(tab);
                foreach (var it in items)
                    if (it.Item.TypeHash == typeHash) candidates.Add((tab, it));
            }
            foreach (var (tab, placed) in candidates.OrderBy(c => c.Placed.Item.StackSize).ThenBy(c => c.Tab))
            {
                if (left <= 0) break;
                int stackSize = Math.Max(1, (int)placed.Item.StackSize);
                int take = Math.Min(left, stackSize);
                var change = tabChanges.TryGetValue(tab, out var existing) ? existing : tabChanges[tab] = ([], []);
                if (take >= stackSize)
                {
                    if (stash.Take(tab, placed.Id) is not null)
                    {
                        change.Removed.Add(placed.Id);
                        left -= stackSize;
                    }
                }
                else
                {
                    if (stash.Shrink(tab, placed.Id, take) is { } shrunk)
                    {
                        change.Changed.Add(shrunk);
                        left -= take;
                    }
                }
            }
        }
        if (tabChanges.Count > 0)
        {
            Later(player, async p =>
            {
                foreach (var (tab, change) in tabChanges)
                    await SendTabChange(p, stash, tab, change.Removed, change.Changed, $"le-trade-plus: {why}, stash tab {tab}");
            });
        }
        return (true, "ok");
    }

    /// <summary>The "escrow_craft" request: atomically verifies payment + craftable base item, takes both from the
    /// player's personal stash or main inventory, and returns the serialized base item snapshot for C2R crafting.</summary>
    public (bool Ok, string Message, JsonObject? Data) EscrowCraft(JsonObject request)
    {
        string account = (string?)request["account"] ?? "", league = (string?)request["league"] ?? "";
        string what = (string?)request["what"] ?? "Craft order";
        int priceChaos = (int?)request["priceChaos"] ?? 0;
        int divineChaos = Math.Max(1, (int?)request["divineChaos"] ?? 100);
        if (account.Length == 0 || (uint?)request["itemId"] is not uint itemId) return (false, "account and itemId are required", null);
        if (priceChaos <= 0) return (false, "priceChaos must be positive", null);
        if (Online(account) is not { } player) return (false, "Log in with a character of that account first: craft escrow runs in game.", null);

        // Locate item first (read-only validation).
        var stash = PersonalStashOf(player);
        var bag = ItemsOf(player);
        int? stashTab = null;
        InventoryItem? found = null;
        if (stash.Find(itemId) is (int t, var sItem)) { stashTab = t; found = sItem; }
        else if (bag.Items(PlayerInventories.MainInventory).FirstOrDefault(i => i.Id == itemId) is { } bItem) { found = bItem; }
        if (found is null) return (false, "The selected base item is no longer in your stash or inventory.", null);
        if (found.Item.Corrupted || found.Item.Mirrored) return (false, "Corrupted or mirrored items cannot be crafted.", null);

        // Validate + take payment FIRST (so if player can't afford it, item stays untouched).
        var (paid, paidWith) = Pay(player, account, priceChaos, divineChaos, what);
        if (!paid) return (false, paidWith, null);

        InventoryItem? taken;
        if (stashTab is int tab)
        {
            taken = stash.Take(tab, itemId);
            if (taken is null)
            {
                // Refund payment if the item vanished concurrently.
                var (refund, _) = sales.PrepareReward(account, league, new JsonArray(new JsonObject { ["currency"] = "chaos", ["amount"] = priceChaos }), $"Refund: {what}");
                refund?.Invoke();
                return (false, "The base item could not be taken from your stash; payment refunded to Faustus's Earnings.", null);
            }
            Later(player, p => SendTabChange(p, stash, tab, [itemId], [], $"le-trade-plus: {what} base escrowed from tab {tab}"));
        }
        else
        {
            taken = bag.Remove(PlayerInventories.MainInventory, itemId);
            if (taken is null)
            {
                var (refund, _) = sales.PrepareReward(account, league, new JsonArray(new JsonObject { ["currency"] = "chaos", ["amount"] = priceChaos }), $"Refund: {what}");
                refund?.Invoke();
                return (false, "The base item could not be taken from your inventory; payment refunded to Faustus's Earnings.", null);
            }
            Later(player, p => Send(p, InstanceItems.InventoryChange(PlayerInventories.InventoryId(PlayerInventories.MainInventory),
                bag.NextRevision(PlayerInventories.MainInventory), [itemId], []), $"0x00bf inventory: {what} base escrowed"));
        }
        var catalog = ItemsFor(player);
        return (true, $"Escrowed base and paid {paidWith}.", new JsonObject
        {
            ["paidText"] = paidWith,
            ["item"] = MerchantShops.Describe(taken.Item, catalog),
        });
    }

    /// <summary>The "pay" request: charges Chaos (or whole Divines + Chaos change to Faustus Earnings) from personal stash.</summary>
    public (bool Ok, string Message, JsonObject? Data) PayRequest(JsonObject request)
    {
        string account = (string?)request["account"] ?? "";
        string what = (string?)request["what"] ?? "LE.trade order";
        int priceChaos = (int?)request["priceChaos"] ?? 0;
        int divineChaos = Math.Max(1, (int?)request["divineChaos"] ?? 100);
        if (account.Length == 0 || priceChaos <= 0) return (false, "account and positive priceChaos are required", null);
        if (Online(account) is not { } player) return (false, "Log in with a character of that account first: payment is taken from your stash.", null);
        var (ok, text) = Pay(player, account, priceChaos, divineChaos, what);
        return (ok, text, ok ? new JsonObject { ["paidText"] = text } : null);
    }

    /// <summary>The "refund" request: credits Faustus Merchant Tab Earnings (used for craft refunds, wanted savings, and deferred liquidation payouts).</summary>
    public (bool Ok, string Message) RefundRequest(JsonObject request)
    {
        string account = (string?)request["account"] ?? "", league = (string?)request["league"] ?? "";
        string text = (string?)request["text"] ?? "LE.trade payout";
        if (account.Length == 0) return (false, "account is required");
        var (pay, error) = sales.PrepareReward(account, league, request["reward"], text);
        if (pay is null) return (false, error!);
        pay();
        return (true, text);
    }

    /// <summary>The "deliver" request: places a crafted/purchased item (via <c>spec</c>) or stackable currency/items (via <c>stack</c>)
    /// into the player's personal stash (or main inventory fallback). Safe: if full, returns ok=false without losing items.</summary>
    public (bool Ok, string Message, JsonObject? Data) DeliverRequest(JsonObject request)
    {
        string account = (string?)request["account"] ?? "", text = (string?)request["text"] ?? "Item delivered";
        if (account.Length == 0) return (false, "account is required", null);
        if (Online(account) is not { } player) return (false, "Log in with a character of that account first to claim items into your stash.", null);

        var stash = PersonalStashOf(player);
        var catalog = ItemsFor(player);
        var random = new Random();

        if (request["spec"] is JsonObject spec)
        {
            var item = SpecItems.Build(spec, random, out string? error, out _, player);
            if (item is null) return (false, $"Could not build item: {error}", null);
            var (placed, where, send) = PlaceSingle(player, stash, item, text);
            if (!placed) return (false, "No free space in your personal stash or inventory — make room and click Claim again.", null);
            Later(player, send!);
            return (true, $"{text} ({where}).", new JsonObject { ["delivered"] = 1, ["left"] = 0, ["where"] = where });
        }

        if (request["stack"] is JsonObject stack)
        {
            string typeId = (string?)stack["type"] ?? "";
            int amount = (int?)stack["amount"] ?? 0;
            if (typeId.Length == 0 || amount <= 0) return (false, "stack.type and positive stack.amount are required", null);
            string? metadata = typeId.StartsWith("Metadata/", StringComparison.Ordinal) ? typeId : notes.MetadataOf(typeId);
            if (metadata is null || catalog.Find(metadata) is not { Supported: true } baseType)
                return (false, $"Unknown item type \"{typeId}\".", null);

            int left = amount;
            var sendActions = new List<Func<Player, Task>>();
            var usedTabs = new List<string>();
            // Prefer tabs that accept the item (slotted tabs first so currency lands in Currency tab, etc.), then normal tabs.
            foreach (int tab in CandidateDeliveryTabs(stash, preferSlotted: true))
            {
                if (left <= 0) break;
                var make = ItemCatalog.Create(baseType, random: random) with { StackSize = (ushort)Math.Min(left, ushort.MaxValue) };
                if (stash.AddStacked(tab, make, ShapeOf, out _) is { Any: true } res)
                {
                    int put = Math.Min(left, ushort.MaxValue) - res.Left;
                    left -= put;
                    if (!usedTabs.Contains(stash.NameOf(tab))) usedTabs.Add(stash.NameOf(tab));
                    var changed = res.Changed.Concat(res.Added).ToList();
                    int t = tab;
                    sendActions.Add(p => SendTabChange(p, stash, t, [], changed, $"le-trade-plus: {text} (+{put}) in tab {t}"));
                }
            }
            if (left > 0)
            {
                var bag = ItemsOf(player);
                var make = ItemCatalog.Create(baseType, random: random) with { StackSize = (ushort)Math.Min(left, ushort.MaxValue) };
                var mainLimits = PlayerInventories.ResolveStackLimits(make, ShapeOf);
                var added = bag.AddStacked(PlayerInventories.MainInventory, make, ShapeOf, mainLimits);
                if (added.Changed.Count + added.Added.Count > 0)
                {
                    int put = Math.Min(left, ushort.MaxValue) - added.Left;
                    left -= put;
                    usedTabs.Add("Inventory");
                    var changed = added.Changed.Concat(added.Added).ToList();
                    sendActions.Add(p => Send(p, InstanceItems.InventoryChange(PlayerInventories.InventoryId(PlayerInventories.MainInventory),
                        bag.NextRevision(PlayerInventories.MainInventory), [], changed), $"0x00bf inventory: {text} (+{put})"));
                }
            }
            int delivered = amount - left;
            if (delivered <= 0) return (false, "No free space in your personal stash or inventory — make room and click Claim again.", null);
            Later(player, async p =>
            {
                foreach (var action in sendActions) await action(p);
                await PlayerOf(p).Tell($"LE.trade: {text} (+{delivered} {baseType.Name} -> {string.Join(", ", usedTabs)}).");
            });
            return (true, $"Delivered {delivered} x {baseType.Name} to {string.Join(", ", usedTabs)}" + (left > 0 ? $" ({left} remaining)." : "."),
                new JsonObject { ["delivered"] = delivered, ["left"] = left, ["where"] = string.Join(", ", usedTabs) });
        }

        return (false, "spec or stack is required", null);
    }

    static IEnumerable<int> CandidateDeliveryTabs(AccountStash stash, bool preferSlotted)
    {
        var visible = stash.Records(null).Where(r => !r.Hidden && r.Type != StashRules.Folder).OrderBy(r => r.Position).ThenBy(r => r.Index).ToList();
        if (preferSlotted)
        {
            foreach (var r in visible.Where(r => !StashRules.IsGrid(r.Type))) yield return r.Index;
        }
        foreach (var r in visible.Where(r => StashRules.IsGrid(r.Type))) yield return r.Index;
        if (!preferSlotted)
        {
            foreach (var r in visible.Where(r => !StashRules.IsGrid(r.Type))) yield return r.Index;
        }
    }

    static (bool Placed, string Where, Func<Player, Task>? Send) PlaceSingle(Player player, AccountStash stash, Item item, string text)
    {
        foreach (int tab in CandidateDeliveryTabs(stash, preferSlotted: false))
        {
            if (stash.AddStacked(tab, item, ShapeOf, out _) is { Any: true, Left: 0 } res)
            {
                var changed = res.Changed.Concat(res.Added).ToList();
                string name = $"stash tab \"{stash.NameOf(tab)}\"";
                int t = tab;
                return (true, name, async p =>
                {
                    await SendTabChange(p, stash, t, [], changed, $"le-trade-plus: {text} into {name}");
                    await PlayerOf(p).Tell($"LE.trade: {text} ({name}).");
                });
            }
        }
        var bag = ItemsOf(player);
        var limits = PlayerInventories.ResolveStackLimits(item, ShapeOf);
        var added = bag.AddStacked(PlayerInventories.MainInventory, item, ShapeOf, limits);
        if (added.Left == 0 && added.Changed.Count + added.Added.Count > 0)
        {
            var changed = added.Changed.Concat(added.Added).ToList();
            return (true, "Inventory", async p =>
            {
                await Send(p, InstanceItems.InventoryChange(PlayerInventories.InventoryId(PlayerInventories.MainInventory),
                    bag.NextRevision(PlayerInventories.MainInventory), [], changed), $"0x00bf inventory: {text}");
                await PlayerOf(p).Tell($"LE.trade: {text} (Inventory).");
            });
        }
        return (false, "", null);
    }

    /// <summary>The "liquidate" request: strictly tab-scoped bulk removal from selected personal stash tabs, with optional
    /// immediate Faustus Earnings payout (<c>reward</c> omitted for deferred Standard/Patient/Consignment escrow tiers).</summary>
    public (bool Ok, string Message) LiquidateRequest(JsonObject request)
    {
        string account = (string?)request["account"] ?? "", league = (string?)request["league"] ?? "";
        string text = (string?)request["text"] ?? "Bulk stash liquidation";
        if (account.Length == 0) return (false, "account is required");
        if (request["tabs"] is not JsonArray tabsArr || tabsArr.Count == 0) return (false, "tabs must be a non-empty array of stash tab indices");
        if (request["items"] is not JsonArray itemsArr || itemsArr.Count == 0) return (false, "items must be a non-empty array");
        if (Online(account) is not { } player) return (false, "Log in with a character of that account first: liquidation runs in game.");

        var allowedTabs = new HashSet<int>();
        foreach (var n in tabsArr)
            if (n is not null) allowedTabs.Add((int)n);
        if (allowedTabs.Count == 0) return (false, "no valid stash tab indices provided");

        var wants = new List<(uint TypeHash, int Amount, string Name)>();
        foreach (var node in itemsArr)
        {
            if (node is not JsonObject obj) continue;
            string typeId = (string?)obj["type"] ?? "";
            int amount = (int?)obj["amount"] ?? 0;
            if (typeId.Length == 0 || amount <= 0) continue;
            string? metadata = typeId.StartsWith("Metadata/", StringComparison.Ordinal) ? typeId : notes.MetadataOf(typeId);
            if (metadata is null) return (false, $"unknown item type \"{typeId}\"");
            wants.Add((InstanceEntities.ObjectTypeHash(metadata), amount, (string?)obj["name"] ?? typeId));
        }
        if (wants.Count == 0) return (false, "no valid items to liquidate");

        // Prepare reward BEFORE taking items (if immediate payout requested).
        Action? pay = null;
        if (request["reward"] is JsonArray rewardArr && rewardArr.Count > 0)
        {
            var (prepPay, prepErr) = sales.PrepareReward(account, league, rewardArr, text);
            if (prepPay is null) return (false, prepErr!);
            pay = prepPay;
        }

        var (ok, message) = TakeFromTabs(player, allowedTabs, wants, text);
        if (!ok) return (false, message);
        pay?.Invoke();
        return (true, text);
    }

    /// <summary>Pays a price from the personal stash: Chaos Orbs, else whole Divine Orbs with the change in Chaos to Faustus's
    /// Earnings. Nothing is taken when the stash holds neither or the change cannot be paid back (e.g. no Merchant Tab).
    /// Text: what was paid, or why not.</summary>
    internal (bool Ok, string Text) Pay(Player player, string account, int price, int divineChaos, string what)
    {
        if (TakeFromStash(player, Hash("chaos"), price, $"{what} paid")) return (true, $"{price} Chaos Orbs");
        int divines = (price + divineChaos - 1) / divineChaos, back = divines * divineChaos - price;
        var (change, error) = back > 0
            ? sales.PrepareReward(account, player.Character.League ?? "", new JsonArray(new JsonObject { ["currency"] = "chaos", ["amount"] = back }), $"Change for {what}")
            : (null, null);
        if (back > 0 && change is null)
            return (false, $"Pay {price} Chaos Orbs instead: the {back} Chaos change for your Divine cannot be paid back ({error ?? "no Earnings"}).");
        if (!TakeFromStash(player, Hash("divine"), divines, $"{what} paid"))
            return (false, $"Your stash holds neither {price} Chaos Orbs nor {divines} Divine Orb{(divines == 1 ? "" : "s")}.");
        change?.Invoke();
        return (true, $"{divines} Divine Orb{(divines == 1 ? "" : "s")}" + (change is null ? "" : $", {back} Chaos change in Faustus's Earnings"));
    }

    uint Hash(string currency) => InstanceEntities.ObjectTypeHash(notes.MetadataOf(currency) ?? throw new InvalidOperationException($"no {currency}"));

    // ---- Boss kills ----

    /// <summary>The "bossjobs" request: <c>{account, league, jobs: [{id, boss, arm: [...], varieties: [...], reward}]}</c>, every accepted
    /// boss job of the account; jobs not in it are dropped.</summary>
    public (bool Ok, string Message) SyncBossJobs(JsonObject request)
    {
        string account = (string?)request["account"] ?? "", league = (string?)request["league"] ?? "";
        if (account.Length == 0 || request["jobs"] is not JsonArray jobs) return (false, "account and jobs are required");
        lock (_bossLock)
        {
            var keep = new HashSet<string>(StringComparer.Ordinal);
            foreach (var node in jobs)
            {
                if (node is not JsonObject j || (string?)j["id"] is not { } id || _ended.Contains(id)) continue;
                keep.Add(id);
                if (_boss.ContainsKey(id)) continue;
                _boss[id] = new BossJob
                {
                    Id = id, Boss = (string?)j["boss"] ?? "the boss", Account = account, League = league, Reward = j["reward"]?.DeepClone(),
                    Varieties = Set(j["varieties"]),
                    Arm = Set(j["arm"] ?? j["varieties"]),
                    Areas = Set(j["areas"]),
                    Uber = (bool?)j["uber"] ?? false, KillAll = (bool?)j["killAll"] ?? false,
                };
            }
            foreach (var id in _boss.Values.Where(b => string.Equals(b.Account, account, StringComparison.OrdinalIgnoreCase) && !keep.Contains(b.Id)).Select(b => b.Id).ToList())
                _boss.Remove(id);
            return (true, $"{keep.Count} boss job(s)");
        }
    }

    /// <summary>Accepted boss clients of this player whose boss lives in the area <paramref name="areaId"/>: each joins the
    /// party there as in a real carry, so the boss has more life (AuraBots.ExpectedPartySize).</summary>
    public int BossClientsIn(Player player, string areaId)
    {
        string account = player.Character.Account ?? CharacterName(player);
        lock (_bossLock)
            return _boss.Values.Count(b => string.Equals(b.Account, account, StringComparison.OrdinalIgnoreCase) && b.Areas.Contains(areaId));
    }

    /// <summary>An Uber pinnacle run, as LocalExile's AtlasModule.IsUberBossRun tells it: area level 85+ or opened with an Uber
    /// key (BaseItemTypes rows 4179-4185, the CurrencyUberBossKey* fragments). shortcut: no Atlas-keystone check (a normal
    /// key with an Uber keystone), add it if a job should count those.</summary>
    static bool UberRun(Player player) =>
        global::Game.MapRunOf(player) is { } run && (run.Area.Level >= 85 || run.ItemRow is >= 4179 and <= 4185);

    static HashSet<string> Set(JsonNode? list) =>
        new((list as JsonArray ?? []).Select(v => (string?)v ?? "").Where(v => v.Length > 0), StringComparer.Ordinal);

    /// <summary>Tick: sends what waits for this client, and watches its boss jobs (twice a second).</summary>
    public async Task Tick(Player player, double seconds)
    {
        if (!player.HasClient) return;
        // Flush queued stash/inventory UI packets ONLY in town or hideout to avoid the 0xC0000005 in-map crash.
        if ((InTown(player) || HideoutCatalog.ByArea(player.Layout.Hash) is not null)
            && _later.TryGetValue(CharacterName(player), out var queue))
            while (queue.TryDequeue(out var send)) await send(player);

        string account = player.Character.Account ?? CharacterName(player);
        long now = Environment.TickCount64;
        if (_lastLook.TryGetValue(account, out long last) && now - last < 500) return;
        _lastLook[account] = now;
        List<(BossJob Job, string Why)> failed = [];
        lock (_bossLock)
        {
            foreach (var job in _boss.Values.Where(b => string.Equals(b.Account, account, StringComparison.OrdinalIgnoreCase)))
            {
                if (job.Armed is null)
                {
                    if (player.PlayerLife > 0 && (!job.Uber || UberRun(player)) && player.Area.Monsters.Values.Any(m => !m.Dead && m.Life > 0 && m.Variety is { } v && job.Arm.Contains(v.Id)))
                    {
                        job.Armed = player.Instance;
                        mod.Log($"boss job {job.Id}: {CharacterName(player)} faces {job.Boss}");
                    }
                }
                else if (player.PlayerLife == 0) failed.Add((job, "you died"));
                else if (!ReferenceEquals(job.Armed, player.Instance)) failed.Add((job, $"you left {job.Boss}'s area"));
            }
            foreach (var (job, _) in failed) End(job);
        }
        foreach (var (job, why) in failed)
        {
            LeTradeBridgeMod.Emit("bossjob", new JsonObject { ["id"] = job.Id, ["account"] = job.Account, ["outcome"] = "failed", ["reason"] = why });
            await PlayerOf(player).Tell($"LE.trade: boss job failed ({why}). No reward; accept it again on the Services page.");
        }
    }

    /// <summary>A kill of an accepted job's boss pays the job.</summary>
    public async Task OnKill(MonsterKill kill)
    {
        string account = kill.Player.Character.Account ?? CharacterName(kill.Player);
        List<BossJob> done;
        lock (_bossLock)
        {
            done = [.. _boss.Values.Where(b => string.Equals(b.Account, account, StringComparison.OrdinalIgnoreCase) && b.Varieties.Contains(kill.Monster.VarietyId)
                && (!b.Uber || UberRun(kill.Player))
                && (!b.KillAll || !kill.Player.Area.Monsters.Values.Any(m => !m.Dead && m.Life > 0 && m.ObjectId != kill.Monster.ObjectId && m.Variety is { } v && b.Varieties.Contains(v.Id))))];
            foreach (var job in done) End(job);
        }
        foreach (var job in done)
        {
            var (pay, error) = sales.PrepareReward(job.Account, job.League, job.Reward, $"Boss kill: {job.Boss} is dead, your client paid");
            pay?.Invoke();
            LeTradeBridgeMod.Emit("bossjob", new JsonObject
            {
                ["id"] = job.Id, ["account"] = job.Account, ["outcome"] = pay is null ? "failed" : "done", ["reason"] = error ?? "killed",
            });
            if (pay is null) mod.Log($"boss job {job.Id}: the reward could not be paid ({error})");
            await PlayerOf(kill.Player).Tell(pay is null ? $"LE.trade: {job.Boss} is dead, but the reward could not be paid: {error}"
                : $"LE.trade: {job.Boss} is dead. Your reward waits in Faustus's Earnings.");
        }
    }

    void End(BossJob job)
    {
        _boss.Remove(job.Id);
        _ended.Add(job.Id);
    }
}
