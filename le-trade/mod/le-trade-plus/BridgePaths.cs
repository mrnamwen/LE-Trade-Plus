namespace LeTrade.Bridge;

/// <summary>Centralized paths and identifiers for the <c>le-trade-plus</c> mod.</summary>
internal static class BridgePaths
{
    public const string ModId = "le-trade-plus";
    public const string LegacyModId = "le-trade-bridge";

    public static readonly string Root = Path.Combine("data", "mods", ModId);
    public static readonly string LegacyRoot = Path.Combine("data", "mods", LegacyModId);
    public static readonly string Requests = Path.Combine(Root, "requests");
    public static readonly string Replies = Path.Combine(Root, "replies");
    public static readonly string Events = Path.Combine(Root, "events");
    public static readonly string Loaded = Path.Combine(Root, "loaded.json");
    public static readonly string Players = Path.Combine(Root, "players.json");
    public static readonly string ServerState = Path.Combine(Root, "server.json");
    public static readonly string ClientLanguageFile = Path.Combine(Root, "client-language.txt");
    public static readonly string MarketMap = Path.Combine(Root, "market-map.json");
    public static readonly string MarketDataCache = Path.Combine(Root, "market-data-cache");
    public static readonly string FaustusCells = Path.Combine(Root, "faustus-cells.json");
    public static readonly string Notices = Path.Combine(Root, "notices");
    public static readonly string Merchant = Path.Combine(Root, "merchant");
    public static readonly string Stash = Path.Combine(Root, "stash");
    public static readonly string AuraBots = Path.Combine(Root, "aura-bots.json");
}
