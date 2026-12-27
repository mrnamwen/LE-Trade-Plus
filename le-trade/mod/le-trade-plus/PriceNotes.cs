using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace LeTrade.Bridge;

/// <summary>
/// The price a player writes on an item (its Price Note, ADR 0005): <c>~price 3 divine</c> or <c>~b/o 40 chaos</c>, whole
/// numbers, in a currency LE.trade knows (its <c>currencies.json</c>, shipped in the mod's server folder).
/// </summary>
sealed partial class PriceNotes
{
    readonly Dictionary<string, string> _currencyByWord = new(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string, (string Metadata, string Text)> _currencies = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>A currency's BaseItemTypes id (Metadata/Items/Currency/…), for its type hash; null when LE.trade does not know it.</summary>
    public string? MetadataOf(string currency) => _currencies.TryGetValue(currency, out var c) ? c.Metadata : null;

    /// <summary>A currency's name as the game writes it ("Divine Orb").</summary>
    public string TextOf(string currency) => _currencies.TryGetValue(currency, out var c) ? c.Text : currency;

    public PriceNotes(string serverFolder)
    {
        // The short names players write, for the currencies LE.trade prices in.
        string[][] aliases =
        [
            ["chaos", "chaos", "c", "chaos orb", "chaos orbs"],
            ["divine", "divine", "div", "divines", "divine orb", "divine orbs", "d"],
            ["exalted", "exalted", "exalt", "exalts", "exa", "ex", "exalted orb", "exalted orbs"],
            ["mirror", "mirror", "mirrors", "mir", "mirror of kalandra"],
        ];
        foreach (var (id, metadata, text) in Currencies(serverFolder)) _currencies[id] = (metadata, text);
        var known = _currencies.Keys.ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var row in aliases)
            if (known.Count == 0 || known.Contains(row[0]))
                foreach (string word in row.Skip(1)) _currencyByWord[word] = row[0];
        foreach (string id in known) _currencyByWord.TryAdd(id, id);
    }

    static List<(string Id, string Metadata, string Text)> Currencies(string serverFolder)
    {
        try
        {
            string file = Path.Combine(serverFolder, "data", "currencies.json");
            if (!File.Exists(file) || JsonNode.Parse(File.ReadAllText(file))?["currencies"] is not JsonArray list) return [];
            return [.. list.Select(c => ((string?)c?["id"], (string?)c?["metadata"], (string?)c?["text"]))
                .Where(c => c.Item1 is not null && c.Item2 is not null).Select(c => (c.Item1!, c.Item2!, c.Item3 ?? c.Item1!))];
        }
        catch (Exception e) when (e is IOException or JsonException or InvalidOperationException) { return []; }
    }

    /// <summary>The price in a note, or null when there is none LE.trade reads.</summary>
    public (int Amount, string Currency)? Parse(string? note)
    {
        if (string.IsNullOrWhiteSpace(note)) return null;
        var m = Note().Match(note.Trim());
        if (!m.Success || !int.TryParse(m.Groups["amount"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out int amount) || amount <= 0) return null;
        return _currencyByWord.TryGetValue(m.Groups["currency"].Value.Trim(), out var id) ? (amount, id) : null;
    }

    // AutopriceTables repurposes a hidden currency row. Recognise its stock code and label too,
    // so a pending request survives a client update before the table overrides are loaded.
    public bool IsAutoprice(string? note) => note is not null && AutopriceNote().IsMatch(note.Trim());

    [GeneratedRegex(@"^~(?:price|b/o)\s+\d+\s+(?:autoprice|infused-engineers-orb|Infused Engineer['’]s Orb)$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex AutopriceNote();

    [GeneratedRegex(@"^~(?:price|b/o)\s+(?<amount>\d+)\s+(?<currency>[A-Za-z][A-Za-z ]*?)\s*$", RegexOptions.IgnoreCase)]
    private static partial Regex Note();
}
