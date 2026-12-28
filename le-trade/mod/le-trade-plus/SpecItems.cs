using System.Text.Json.Nodes;
using GameServer.Core.Protocol.Instance;

namespace LeTrade.Bridge;

/// <summary>A game item from one of LE.trade's /item_give specs (item-spec.ts).</summary>
static class SpecItems
{
    /// <summary>The item, or null with the reason. Equipment comes from ItemCrafter, which knows no unique names: a unique
    /// takes its name word and art from LocalExile's own unique (the mods and values stay LE.trade's, so the item is the
    /// one listed). A gem (spec "gem": name, level, quality) is made as LocalExile makes a divination card's gem, which
    /// ItemCrafter refuses. <paramref name="warning"/>: the item was built, but not quite as listed.</summary>
    public static Item? Build(JsonObject spec, Random random, out string? error, out string? warning, Player? player = null)
    {
        warning = null;
        if (spec["misc"] is JsonObject misc) return Misc(spec, misc, player, out error);
        if (spec["mercenary"] is JsonObject mercSpec) return BuildMercenaryWarrant(mercSpec, random, out error);
        if (spec["beast"] is JsonObject beastSpec) return BuildCapturedBeast(beastSpec, random, out error);
        bool corrupted = spec["states"] is JsonArray states && states.Any(s => (string?)s == "corrupted");
        if (spec["gem"] is JsonObject gem)
        {
            string name = (string?)gem["name"] ?? "";
            // By exact name over every gem row, not FindGem: that skips what LocalExile never creates on its own, the ordinary
            // Awakened supports (disabled since 3.28), which still work when socketed (their stats apply).
            var found = Items.All.Select(t => (Type: t, Gem: Items.Gem(t))).Where(x => x.Gem is not null)
                .SelectMany(x => x.Gem!.Variants.Select(v => (x.Type, Variant: v, Info: x.Gem!)))
                .Where(x => x.Variant.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(x => x.Variant.Creatable).FirstOrDefault();
            if (found.Info is not { } info) { error = $"no gem \"{name}\" in LocalExile's data"; return null; }
            // Level above the gem's maximum (21/20): experience -1, as a Vaal Orb's or a card's over-levelled gem.
            int level = Math.Clamp((int?)gem["level"] ?? 1, 1, info.MaxLevel + 1);
            error = null;
            return ItemCatalog.Create(found.Type) with
            {
                GemVariant = found.Variant.Index, GemExperience = level > info.MaxLevel ? -1 : info.ExperienceFor(level),
                Quality = (byte)Math.Clamp((int?)gem["quality"] ?? 0, 0, 100), Corrupted = corrupted,
            };
        }
        // A unique map (maps.ts): LocalExile's own named map (its name word and art), as Nessa's shop makes it.
        if ((string?)spec["uniqueMap"] is { } mapName)
        {
            if (global::Game.Uniques.NamedMap(mapName) is not { } named) { error = $"no unique map \"{mapName}\" in LocalExile's data"; return null; }
            error = null;
            return named with { Corrupted = corrupted, ItemLevel = (byte)Math.Clamp((int?)spec["itemLevel"] ?? 84, 1, 100) };
        }
        var give = (JsonObject)spec.DeepClone();
        string? uniqueName = (string?)give["unique"];
        give.Remove("unique");
        // The sockets are laid here, not by ItemCrafter: its layouts know no Abyssal socket (A) and refuse more sockets than
        // the base holds, so those items were not made at all.
        string layout = (string?)give["sockets"] ?? "";
        if (give.ContainsKey("sockets")) give["sockets"] = "";
        var item = ItemCrafter.Build(Items, Rolls, give.ToJsonString(), (int?)spec["itemLevel"] ?? 84, random, out error);
        // ItemCrafter takes only bases that can be fractured; a tincture cannot, so it is built here from the same spec.
        if (item is null && error?.EndsWith("is not a craftable item") == true && Items.Find((string?)spec["base"] ?? "") is { } type
            && type.Components.Contains("Mods") && !type.Stackable) item = Plain(type, spec, corrupted, random, out error);
        if (item is not null && layout.Split(' ', StringSplitOptions.RemoveEmptyEntries) is { Length: > 0 } groups)
            item = item with
            {
                Sockets = [.. string.Concat(groups).Select(c => new ItemSocket(c switch
                {
                    'R' => SocketColour.Red, 'G' => SocketColour.Green, 'B' => SocketColour.Blue,
                    'A' => SocketColour.Abyss, 'D' => SocketColour.Delve, _ => SocketColour.White,
                }))],
                Links = [.. groups.Select(g => (byte)g.Length)],
            };
        // A Blighted / Blight-ravaged map (maps.ts): the blight implicit, as a Blight chest drops it (no anoints).
        if (item is not null && (string?)spec["blight"] is { } blight)
            item = GameServer.Modules.Blight.BlightChests.MakeBlightedMap(item, blight == "ravaged", false, random, Items.Mods);
        // An Originator influenced map: the MapZanaInfluenced implicit, as LocalExile's NessaMapStock adds it.
        if (item is not null && spec["originator"] is JsonValue o && o.GetValue<bool>())
        {
            if (Items.Mods.ById("MapZanaInfluenced") is { } originator)
                item = item with { Mods = [.. item.Mods, originator.With(ModSection.Implicit, [1, 5], random)] };
            else warning = "no Originator implicit in LocalExile's data: shown without it";
        }
        // A real Valdo Map (ValdoMaps.cs parity): MapKeyReliquary + RelicStyle + ContentData + MapKeyData(RewardWord, Area).
        // Handle both explicit spec["valdo"] and legacy/migrated MapKeyReliquary specs without valdo payload.
        if (item is not null && (spec["valdo"] is JsonObject || string.Equals((string?)spec["base"], "Metadata/Items/Maps/MapKeyReliquary", StringComparison.Ordinal)))
        {
            var valdo = spec["valdo"] as JsonObject;
            string rewardName = (string?)valdo?["reward"] ?? "";
            if (string.IsNullOrWhiteSpace(rewardName)) rewardName = "Mageblood";
            byte foil = (byte)Math.Clamp((int?)valdo?["foil"] ?? 1, 0, 255);
            string? areaId = (string?)valdo?["areaId"];
            ushort? areaHash = null;
            if (valdo?["areaHash"] is JsonValue ahVal && ahVal.TryGetValue<int>(out int ah) && ah is > 0 and <= ushort.MaxValue)
                areaHash = (ushort)ah;
            if ((areaHash is null || string.IsNullOrWhiteSpace(areaId)) && !string.IsNullOrWhiteSpace(areaId))
            {
                var row = GameServer.Core.ClientTables.TableOrEmpty("WorldAreas").FirstOrDefault(r => r.Text("Id") == areaId);
                if (row.Table is not null && row.UIntOrNull("HASH16") is uint h && h is > 0 and <= ushort.MaxValue)
                    areaHash = (ushort)h;
            }
            if (string.IsNullOrWhiteSpace(areaId) || areaHash is null)
            {
                // Deterministic fallback for outcomes like "Twisted Nexus" that have no areaId in world.db.
                var fallbackAreas = GameServer.Core.ClientTables.TableOrEmpty("WorldAreas")
                    .Where(r => r.Text("Id") is { Length: > 0 } id && id.StartsWith("MapWorlds", StringComparison.Ordinal)
                        && r.UIntOrNull("HASH16") is uint fh && fh is > 0 and <= ushort.MaxValue)
                    .ToList();
                if (fallbackAreas.Count > 0)
                {
                    var picked = fallbackAreas[Math.Abs(StringComparer.OrdinalIgnoreCase.GetHashCode(rewardName)) % fallbackAreas.Count];
                    areaId = picked.Text("Id");
                    areaHash = (ushort)picked.UIntOrNull("HASH16")!;
                }
            }
            var content = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["valdo.reward"] = rewardName,
                ["valdo.foil"] = foil.ToString(System.Globalization.CultureInfo.InvariantCulture),
            };
            if (!string.IsNullOrEmpty(areaId)) content["valdo.area"] = areaId;
            uint? rewardWord = ResolveValdoRewardWord(rewardName, random);
            item = item with
            {
                RelicStyle = foil,
                ContentData = content,
                MapKey = new MapKeyData(RewardWord: rewardWord, Area: areaHash),
            };
        }
        if (item is null || uniqueName is null) return item;
        // LocalExile's ItemCrafter.Build auto-injects normal cluster jewel enchantments (JewelExpansionPassiveNodes /
        // JewelExpansionJewelNodes*) when building on a Cluster Jewel base. Unique cluster jewels (Voices, Megalomaniac,
        // One With Nothing, etc.) must NOT receive unrequested enchantments.
        var requestedEnchants = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (spec["mods"] is JsonArray specMods)
            foreach (var sm in specMods)
                if (string.Equals((string?)sm?["section"], "enchant", StringComparison.OrdinalIgnoreCase)
                    && (string?)sm?["id"] is { Length: > 0 } eid)
                    requestedEnchants.Add(eid);
        if (item.Mods.Any(m => m.Section == ModSection.Enchant))
        {
            var filteredMods = item.Mods.Where(m => m.Section != ModSection.Enchant
                || (Items.Mods.ByHash(m.Hash)?.Id is { } id && requestedEnchants.Contains(id))).ToList();
            if (filteredMods.Count != item.Mods.Count) item = item with { Mods = filteredMods };
        }
        // Match multi-base uniques (Combat Focus, Grand Spectrum, Precursor's Emblem, etc.) by both name and base type.
        string baseId = (string?)spec["base"] ?? "";
        var baseName = Items.Find(baseId)?.Name ?? baseId;
        Item? unique = (baseName.Length > 0 && global::Game.Uniques.Find(uniqueName, baseName) is { } exactDef
                ? global::Game.Uniques.Create(exactDef, random) : null)
            ?? (baseId.Length > 0 && baseId != baseName && global::Game.Uniques.Find(uniqueName, baseId) is { } exactIdDef
                ? global::Game.Uniques.Create(exactIdDef, random) : null)
            ?? global::Game.Uniques.Create(uniqueName, random);
        if (unique is not null)
            return item with { Rarity = ItemRarity.Unique, NameWords = unique.NameWords, VisualIdentity = unique.VisualIdentity };
        warning = $"no unique \"{uniqueName}\" in LocalExile's data: shown without its name";
        return item;
    }

    /// <summary>A non-equipment item (LE.trade misc.ts): corpses, embers, fragments, logbooks, blueprints, relics ... Made by
    /// LocalExile's own code for its kind, with the spec's seed, so every build of one listing is the same item. Charts,
    /// wombgifts and Inscribed Ultimatums need the character the item is for (their rolls read its game data).</summary>
    static Item? Misc(JsonObject spec, JsonObject misc, Player? player, out string? error)
    {
        error = null;
        string baseId = (string?)spec["base"] ?? "", kind = (string?)misc["kind"] ?? "plain";
        if (Items.Find(baseId) is not { Supported: true } type) { error = $"no item \"{baseId}\" LocalExile can make"; return null; }
        var rng = new Random((int?)misc["seed"] ?? 0);
        byte level = (byte)Math.Clamp((int?)spec["itemLevel"] ?? 83, 1, 100);
        Item? item = kind switch
        {
            "logbook" => GameServer.Modules.Expedition.ExpeditionLogbooks.Create(level, rng, false),
            "chronicle" => GameServer.Modules.Incursion.IncursionTemple.Create($"le-trade {misc["seed"]}", level) is { } temple
                ? ItemCatalog.Create(type, random: rng) with { ItemLevel = level, Identified = true, IncursionTemple = temple.ItemData(level, rng, randomizeTiers: true) }
                : null,
            "blueprint" => Blueprint(type, rng),
            "magic" => Rolls.Roll(ItemCatalog.Create(type, random: rng) with { ItemLevel = level }, ItemRarity.Magic, rng) with { Identified = true },
            "unique" => GameServer.Modules.Sanctum.SanctumRelics.CreateNamedUnique((string?)spec["unique"] ?? "", rng),
            "wombgift" when player is not null => GameServer.Modules.Breach.BreachTables.MakeWombgift(player, baseId, level, rng),
            "ultimatum" when player is not null => GameServer.Modules.Ultimatum.UltimatumModule.CreateInscribedReward(player, level, rng),
            // A chart's room comes with it as a reward item does (DeepwaterCharts.RewardItem); not the tutorial offer.
            "chart" when player is not null => GameEvents.ResolveRewardItem(player, int.MinValue, ItemCatalog.Create(type, random: rng) with { ItemLevel = level }, type),
            "wombgift" or "ultimatum" or "chart" => null,
            _ => ItemCatalog.Create(type, random: rng) with { ItemLevel = level },
        };
        if (item is null) error = $"{kind} \"{type.Name}\" not made{(player is null ? " (no character to make it for)" : "")}";
        return item;
    }

    /// <summary>A fully revealed blueprint (item level 83, all wings), as LocalExile's divination card reward makes one
    /// (DivinationBlueprintRewards, internal to the game module: its rolls, the same tables).</summary>
    static Item? Blueprint(ItemCatalog.BaseType type, Random random)
    {
        var area = GameServer.Core.ClientTables.Table("HeistAreas").Where(r => r.IntOrNull("Blueprint_BaseItemTypesKey") == type.Row).ToArray();
        if (area.Length != 1) return null;
        var jobs = area[0].Ints("HeistJobsKeys").Where(j => j is >= 0 and < 255).ToArray();
        if (jobs.Length < 3) return null;
        var rewards = GameServer.Core.ClientTables.Table("HeistChestRewardTypes");
        var rooms = rewards.Select((r, row) => (Row: row, Min: r.Int("MinLevel"), Max: r.Int("MaxLevel"),
            Weight: r.Int("Weight"), Jobs: r.Ints("HeistJobsKey").ToHashSet())).ToArray();
        int escape = Enumerable.Range(0, rewards.Count).FirstOrDefault(r => rewards[r].Text("Id") == "EscapeRoom", -1);
        if (escape < 0) return null;
        var wings = new List<HeistWing>();
        for (int i = 0, count = random.Next(3, 5); i < count; i++)
        {
            var pickedJobs = jobs.OrderBy(_ => random.Next()).Take(3).ToArray();
            var allowed = rooms.Where(r => r.Row < 128 && r.Min <= 83 && r.Max >= 83 && r.Weight > 0 && r.Jobs.Overlaps(pickedJobs)).ToArray();
            if (allowed.Length == 0) return null;
            var revealed = new List<HeistRoom>();
            for (int j = 0, countRooms = random.Next(4, 9); j < countRooms; j++)
            {
                int draw = random.Next(allowed.Sum(r => r.Weight));
                var selected = allowed[^1];
                foreach (var room in allowed) if ((draw -= room.Weight) < 0) { selected = room; break; }
                revealed.Add(new((byte)selected.Row, true));
            }
            revealed.Add(new((byte)escape, true)); revealed.Add(new((byte)escape, true));
            wings.Add(new(true, [.. pickedJobs.Select((j, n) => new HeistJob((byte)j, n == 0 ? (byte)5 : (byte)random.Next(1, 6)))], [0xff, 0xff, 0xff], revealed));
        }
        return ItemCatalog.Create(type, random: random) with
        {
            ItemLevel = 83, HeistBlueprint = new((uint)random.NextInt64(1, (long)uint.MaxValue + 1), 83, 1, false, wings),
        };
    }

    /// <summary>Builds a real <c>Imprinted Bestiary Orb</c> holding a captured beast using LocalExile's Bestiary module.</summary>
    static Item? BuildCapturedBeast(JsonObject beastSpec, Random random, out string? error)
    {
        error = null;
        int capturableRow = (int?)beastSpec["capturableRow"] ?? -1;
        int varietyRow = (int?)beastSpec["varietyRow"] ?? 0;
        int varietyHash = (int?)beastSpec["varietyHash"] ?? 0;
        byte level = (byte)Math.Clamp((int?)beastSpec["level"] ?? 83, 1, 100);
        bool red = (bool?)beastSpec["red"] ?? true;
        string name = (string?)beastSpec["name"] ?? "";

        if (varietyRow <= 0 || capturableRow < 0)
        {
            var mvTable = GameServer.Core.ClientTables.TableOrEmpty("MonsterVarieties");
            var capTable = GameServer.Core.ClientTables.TableOrEmpty("BestiaryCapturableMonsters");
            if (varietyRow <= 0 && (varietyHash > 0 || name.Length > 0))
            {
                var mv = mvTable.FirstOrDefault(r =>
                    (varietyHash > 0 && r.UIntOrNull("HASH16") == (uint)varietyHash)
                    || (name.Length > 0 && string.Equals(r.Text("Name"), name, StringComparison.OrdinalIgnoreCase)));
                if (mv.Table is not null)
                {
                    varietyRow = mv.Index;
                    if (varietyHash <= 0 && mv.UIntOrNull("HASH16") is uint h && h <= ushort.MaxValue)
                        varietyHash = (int)h;
                }
            }
            if (capturableRow < 0 && varietyRow > 0)
            {
                var cap = capTable.FirstOrDefault(r => r.IntOrNull("MonsterVarietiesKey") == varietyRow);
                if (cap.Table is not null) capturableRow = cap.Index;
            }
        }
        if (varietyRow <= 0)
        {
            error = $"unknown beast \"{name}\" (hash {varietyHash}) in LocalExile data";
            return null;
        }
        if (capturableRow < 0) capturableRow = 0;

        var beast = new GameServer.Modules.Bestiary.BestiaryCaptures.Beast(
            Id: 0,
            Capture: $"le-trade/beast/{capturableRow}/{random.Next()}",
            CapturableRow: capturableRow,
            Variety: (ushort)varietyRow,
            Level: level,
            Red: red,
            Rarity: red ? MonsterRarity.Rare : MonsterRarity.Magic,
            Mods: [],
            NameWords: []);
        var orb = GameServer.Modules.Bestiary.BestiaryItemise.Imprint(Items, beast);
        if (orb is null)
        {
            error = "Imprinted Bestiary Orb base not available in LocalExile data";
            return null;
        }
        if (orb.CapturedVariety == 0 && varietyHash > 0)
        {
            var data = orb.ContentData is null
                ? new Dictionary<string, string>(StringComparer.Ordinal)
                : new Dictionary<string, string>(orb.ContentData, StringComparer.Ordinal);
            data[Item.CapturedMonsterKey] = varietyHash.ToString(System.Globalization.CultureInfo.InvariantCulture);
            orb = orb with { ContentData = data };
        }
        return orb;
    }

    /// <summary>Builds a real <c>MercenaryWarrant</c> item with its <see cref="MercenaryContractData"/> component.</summary>
    static Item? BuildMercenaryWarrant(JsonObject mercSpec, Random random, out string? error)
    {
        error = null;
        if (Items.Find("Metadata/Items/MapFragments/MercenaryWarrant") is not { Supported: true } warrantType)
        {
            error = "MercenaryWarrant base not available in LocalExile data";
            return null;
        }
        ushort buildHash = TryGetUInt(mercSpec["buildHash"], out uint bh) && bh is > 0 and <= ushort.MaxValue ? (ushort)bh : (ushort)0;
        byte level = (byte)Math.Clamp((int?)mercSpec["level"] ?? 83, 1, 84);
        var build = buildHash != 0 ? GameServer.Modules.Mercenary.MercenaryTables.BuildByHash(buildHash) : null;
        if (build is null || build.WieldableItemClasses.Length == 0)
            build = GameServer.Modules.Mercenary.MercenaryTables.Builds.FirstOrDefault(b => b.WieldableItemClasses.Length > 0)
                ?? GameServer.Modules.Mercenary.MercenaryTables.Builds.FirstOrDefault();
        if (build is null || build.Hash16 == 0) { error = "no Mercenary builds loaded"; return null; }

        var rng = mercSpec["seed"] is JsonValue seedVal && seedVal.TryGetValue<int>(out int seed) ? new Random(seed) : random;
        var identity = GameServer.Modules.Mercenary.MercenaryTables.RollIdentity(build, level, rng);

        // Client crashes at 0x14248000F (NULL Words* deref at +0x30) if FirstNameHash32 or SecondNameHash32 is not a valid Words.HASH32.
        uint firstHash = TryGetUInt(mercSpec["firstNameHash"], out uint reqFirst)
            && GameServer.Modules.Mercenary.MercenaryTables.WordTextOf(reqFirst) is not null
            ? reqFirst : identity.FirstNameHash32;
        uint secondHash = TryGetUInt(mercSpec["secondNameHash"], out uint reqSecond)
            && GameServer.Modules.Mercenary.MercenaryTables.WordTextOf(reqSecond) is not null
            ? reqSecond : identity.SecondNameHash32;
        ushort flavourHash = TryGetUInt(mercSpec["flavourHash"], out uint reqFlavour)
            && reqFlavour is > 0 and <= ushort.MaxValue
            && GameServer.Modules.Mercenary.MercenaryTables.FlavourByHash((ushort)reqFlavour) is not null
            ? (ushort)reqFlavour : identity.FlavourHash16;

        if (firstHash == 0 || secondHash == 0 || flavourHash == 0)
        {
            error = "Mercenary name/flavour tables not loaded in LocalExile data";
            return null;
        }

        var skills = ResolveMercenarySkills(mercSpec["skillHashes"] as JsonArray, identity.Skills, level, rng);
        if (skills.Count == 0)
        {
            error = $"no Mercenary skills available for build \"{build.Name}\"";
            return null;
        }

        var baseRec = GameServer.Modules.Mercenary.MercenaryWire.BaseRecord(build.Hash16, level, firstHash, secondHash, flavourHash, skills);
        return ItemCatalog.Create(warrantType) with
        {
            ItemLevel = level,
            Identified = true,
            MercenaryContract = new MercenaryContractData(baseRec),
        };
    }

    static bool TryGetUInt(JsonNode? node, out uint value)
    {
        value = 0;
        if (node is not JsonValue jv) return false;
        if (jv.TryGetValue<uint>(out uint u)) { value = u; return true; }
        if (jv.TryGetValue<ushort>(out ushort us)) { value = us; return true; }
        if (jv.TryGetValue<byte>(out byte b)) { value = b; return true; }
        if (jv.TryGetValue<int>(out int i) && i >= 0) { value = (uint)i; return true; }
        if (jv.TryGetValue<ulong>(out ulong ul) && ul <= uint.MaxValue) { value = (uint)ul; return true; }
        if (jv.TryGetValue<long>(out long l) && l is >= 0 and <= uint.MaxValue) { value = (uint)l; return true; }
        return false;
    }

    static List<GameServer.Modules.Mercenary.MercenaryTables.RolledSkill> ResolveMercenarySkills(
        JsonArray? requestedHashes,
        List<GameServer.Modules.Mercenary.MercenaryTables.RolledSkill> fallbackSkills,
        byte level,
        Random rng)
    {
        if (requestedHashes is not { Count: > 0 }) return fallbackSkills;
        var byRow = fallbackSkills.ToDictionary(s => s.SkillRow);
        var resolved = new List<GameServer.Modules.Mercenary.MercenaryTables.RolledSkill>();
        var seenRows = new HashSet<int>();
        foreach (var node in requestedHashes)
        {
            if (!TryGetUInt(node, out uint sh) || sh is 0 or > ushort.MaxValue) continue;
            var skill = GameServer.Modules.Mercenary.MercenaryTables.SkillByHash((ushort)sh);
            if (skill is null || skill.Hash16 == 0 || !seenRows.Add(skill.Row)) continue;
            if (byRow.TryGetValue(skill.Row, out var existing))
            {
                resolved.Add(existing);
                continue;
            }
            int want = GameServer.Modules.Mercenary.MercenaryTables.SupportCount(skill.SupportCountMode, level, rng);
            var suppRows = new List<int>();
            var suppHashes = new List<ushort>();
            if (want > 0 && skill.PossibleSupports.Length > 0)
            {
                var usedFamilies = new HashSet<int>();
                foreach (int suppRow in skill.PossibleSupports.OrderBy(_ => rng.Next()))
                {
                    if (suppRows.Count >= want) break;
                    var supp = GameServer.Modules.Mercenary.MercenaryTables.SupportOf(suppRow);
                    if (supp is null || supp.Hash16 == 0) continue;
                    if (supp.SupportFamily is int fam && !usedFamilies.Add(fam)) continue;
                    suppRows.Add(supp.Row);
                    suppHashes.Add(supp.Hash16);
                }
            }
            resolved.Add(new(skill.Row, skill.Hash16, suppRows, suppHashes));
        }
        return resolved.Count > 0 ? resolved : fallbackSkills;
    }

    /// <summary>Resolves a Valdo Map reward unique's <c>Words.HASH32</c> without signed int32 overflow.
    /// Matches LocalExile's <c>FoilRewards.NameWord</c> semantics first (exact variant, exact NameKey, named map),
    /// then falls back to <c>Words</c> using <c>UIntOrNull("HASH32")</c>.</summary>
    static uint? ResolveValdoRewardWord(string rewardName, Random random)
    {
        if (string.IsNullOrWhiteSpace(rewardName)) return null;
        try
        {
            var uniques = global::Game.Uniques;
            string key = UniqueCatalog.NameKey(rewardName);
            int variant = rewardName.LastIndexOf(" (", StringComparison.Ordinal);
            if (variant > 0 && rewardName.EndsWith(')') && uniques.Find(rewardName) is { CreationVariant: not null } chosen
                && UniqueCatalog.NameKey(chosen.Name).Equals(UniqueCatalog.NameKey(rewardName[..variant]), StringComparison.OrdinalIgnoreCase)
                && uniques.Create(chosen, random) is { NameWords.Count: > 0 } variantItem)
                return variantItem.NameWords[0];
            var exact = uniques.All.FirstOrDefault(d => UniqueCatalog.NameKey(d.Name).Equals(key, StringComparison.OrdinalIgnoreCase));
            if (exact is not null && uniques.Create(exact, random) is { NameWords.Count: > 0 } exactItem)
                return exactItem.NameWords[0];
            if (uniques.NamedMap(rewardName) is { NameWords.Count: > 0 } mapItem)
                return mapItem.NameWords[0];
        }
        catch (Exception) { /* fall back to Words table lookup */ }

        string stripped = rewardName.LastIndexOf(" (", StringComparison.Ordinal) is int p && p > 0 && rewardName.EndsWith(')')
            ? rewardName[..p] : rewardName;
        var words = GameServer.Core.ClientTables.TableOrEmpty("Words");
        var wordRow = words.FirstOrDefault(r => string.Equals(r.Text("Text"), rewardName, StringComparison.OrdinalIgnoreCase));
        if (wordRow.Table is null && stripped != rewardName)
            wordRow = words.FirstOrDefault(r => string.Equals(r.Text("Text"), stripped, StringComparison.OrdinalIgnoreCase));
        return wordRow.Table is not null ? wordRow.UIntOrNull("HASH32") : null;
    }

    /// <summary>A modifiable base ItemCrafter refuses, with the spec's rarity, level, quality and mods (no sockets,
    /// influences or fractures, which such bases do not have).</summary>
    static Item? Plain(ItemCatalog.BaseType type, JsonObject spec, bool corrupted, Random random, out string? error)
    {
        bool isValdo = string.Equals(type.Id, "Metadata/Items/Maps/MapKeyReliquary", StringComparison.Ordinal);
        var mods = new List<ItemMod>();
        foreach (var m in spec["mods"] as JsonArray ?? [])
        {
            string id = (string?)m?["id"] ?? "";
            if (Items.Mods.ById(id) is not { } mod) { error = $"No mod \"{id}\" in Mods.dat"; return null; }
            var section = isValdo ? ModSection.Explicit : mod.DefaultSection;
            if ((string?)m!["section"] is { } s && !Enum.TryParse(s, true, out section)) { error = $"no mod list {s}"; return null; }
            mods.Add(mod.With(section, m["values"] is JsonArray v ? v.Select(x => (int)x!).ToArray() : [], random));
        }
        if (!Enum.TryParse((string?)spec["rarity"] ?? "normal", true, out ItemRarity rarity)) { error = $"no rarity {spec["rarity"]}"; return null; }
        IReadOnlyList<uint> nameWords = [];
        if (rarity == ItemRarity.Rare)
        {
            if (spec["name"] is JsonArray { Count: >= 2 } nameArr)
            {
                var parsed = new List<uint>(nameArr.Count);
                foreach (var node in nameArr)
                {
                    if (node is JsonValue nv && (nv.TryGetValue<uint>(out uint u) || (nv.TryGetValue<ulong>(out ulong ul) && ul <= uint.MaxValue && (u = (uint)ul) == ul)))
                        parsed.Add(u);
                }
                if (parsed.Count >= 2) nameWords = parsed;
            }
            if (nameWords.Count == 0) nameWords = Rolls.RareName(type, random);
        }
        error = null;
        return ItemCatalog.Create(type) with
        {
            ItemLevel = (byte)Math.Clamp((int?)spec["itemLevel"] ?? 84, 1, 100), Quality = (byte)Math.Clamp((int?)spec["quality"] ?? 0, 0, 100),
            Rarity = rarity, Identified = (bool?)spec["identified"] ?? true, Mods = mods, NameWords = nameWords, Corrupted = corrupted,
        };
    }
}
