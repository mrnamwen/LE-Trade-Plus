using System.Text.Json;
using LocalExile.Client.Sdk;

namespace LeTrade.Client;

/// <summary>
/// Live client-side settings synced from LECE 1.9.0's Mod Configuration Menu (<see cref="IModSettingsService"/>).
/// Supports immediate hot-reload when changed in Pause -> Mods without restarting the client.
/// </summary>
internal static class ClientSettings
{
    public static bool LiveSearchToasts { get; private set; } = true;
    public static bool LiveSearchSound { get; private set; } = true;
    public static float LiveSearchVolume { get; private set; } = 0.7f;
    public static bool OrderAndSaleToasts { get; private set; } = true;
    public static int ToastDurationSeconds { get; private set; } = 6;
    public static bool ShowTimelessSummary { get; private set; } = true;
    public static int AutopriceDiscountPct { get; private set; } = 100;
    public static string LanguageOverride { get; private set; } = "auto";

    public static event Action? Changed;

    public static void Load(IClientContext context)
    {
        try
        {
            var svc = context.Settings;
            Apply(svc.GetRawValues());
            Action onChanged = () =>
            {
                try { Apply(svc.GetRawValues()); }
                catch { }
            };
            svc.Changed += onChanged;
            context.TrackDisposable(new Unsubscriber(() => svc.Changed -= onChanged));
        }
        catch (Exception e) when (e is NotSupportedException or InvalidOperationException)
        {
            // Stub test hosts may not implement IModSettingsService.
        }
    }

    static void Apply(IReadOnlyDictionary<string, object?> raw)
    {
        LiveSearchToasts = ReadBool(raw, "liveSearchToasts", true);
        LiveSearchSound = ReadBool(raw, "liveSearchSound", true);
        LiveSearchVolume = Math.Clamp(ReadFloat(raw, "liveSearchVolume", 0.7f), 0f, 1f);
        OrderAndSaleToasts = ReadBool(raw, "orderAndSaleToasts", true);
        ToastDurationSeconds = Math.Clamp(ReadInt(raw, "toastDurationSeconds", 6), 3, 15);
        ShowTimelessSummary = ReadBool(raw, "showTimelessSummary", true);
        AutopriceDiscountPct = Math.Clamp(ReadInt(raw, "autopriceDiscountPct", 100), 50, 150);
        string lang = ReadString(raw, "language", "auto");
        if (!string.Equals(lang, LanguageOverride, StringComparison.OrdinalIgnoreCase))
        {
            LanguageOverride = lang;
            ClientLocale.ApplyMode(lang);
        }
        Changed?.Invoke();
    }

    static bool ReadBool(IReadOnlyDictionary<string, object?> d, string k, bool def)
    {
        if (!d.TryGetValue(k, out var v) || v is null) return def;
        return v switch
        {
            bool b => b,
            JsonElement je when je.ValueKind is JsonValueKind.True or JsonValueKind.False => je.GetBoolean(),
            _ => bool.TryParse(v.ToString(), out bool b) ? b : def,
        };
    }

    static int ReadInt(IReadOnlyDictionary<string, object?> d, string k, int def)
    {
        if (!d.TryGetValue(k, out var v) || v is null) return def;
        return v switch
        {
            int i => i,
            long l => (int)l,
            double db => (int)Math.Round(db),
            JsonElement je when je.ValueKind == JsonValueKind.Number => je.GetInt32(),
            _ => int.TryParse(v.ToString(), out int i) ? i : def,
        };
    }

    static float ReadFloat(IReadOnlyDictionary<string, object?> d, string k, float def)
    {
        if (!d.TryGetValue(k, out var v) || v is null) return def;
        return v switch
        {
            float f => f,
            double db => (float)db,
            int i => i,
            JsonElement je when je.ValueKind == JsonValueKind.Number => (float)je.GetDouble(),
            _ => float.TryParse(v.ToString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out float f) ? f : def,
        };
    }

    static string ReadString(IReadOnlyDictionary<string, object?> d, string k, string def)
    {
        if (!d.TryGetValue(k, out var v) || v is null) return def;
        return v switch
        {
            string s => s,
            JsonElement je when je.ValueKind == JsonValueKind.String => je.GetString() ?? def,
            _ => v.ToString() ?? def,
        };
    }

    sealed class Unsubscriber(Action dispose) : IDisposable
    {
        public void Dispose() => dispose();
    }
}
