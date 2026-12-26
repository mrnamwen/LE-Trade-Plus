using LocalExile.Client.Sdk;

namespace LeTrade.Client;

/// <summary>
/// Resolves whether the LECE client overlay and Autoprice label should use Simplified Chinese.
/// Controlled by the bridge's <c>language</c> setting in <c>server.json</c> (<c>"auto"</c>, <c>"en"</c>, <c>"zh"</c>).
/// In <c>"auto"</c> mode, follows <c>context.Game.DatTables.ActiveLanguage</c>.
/// </summary>
internal static class ClientLocale
{
    static bool _isChinese;
    static bool? _testOverride;

    public static bool IsChinese => _testOverride ?? _isChinese;

    public static void SetForTests(bool? chinese) => _testOverride = chinese;

    public static void Load(IClientContext context)
    {
        string activeLanguage = "English";
        try { activeLanguage = context.Game.DatTables.ActiveLanguage ?? "English"; }
        catch { }

        // Share the game client's active language with the bridge server for "auto" mode.
        if (ServerAddress.DataDir is { Length: > 0 } dataDir)
        {
            try
            {
                Directory.CreateDirectory(dataDir);
                File.WriteAllText(Path.Combine(dataDir, "client-language.txt"), activeLanguage);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }

        string mode = ServerAddress.ReadLanguage().Trim().ToLowerInvariant();
        ApplyMode(mode, activeLanguage);
    }

    public static void ApplyMode(string mode, string activeLanguage = "English")
    {
        _isChinese = mode.Trim().ToLowerInvariant() switch
        {
            "zh" or "zh-cn" or "cn" or "chinese" => true,
            "en" or "english" => false,
            _ => activeLanguage.Contains("Chinese", StringComparison.OrdinalIgnoreCase)
                || activeLanguage.StartsWith("zh", StringComparison.OrdinalIgnoreCase),
        };
    }

    public static string Pick(string en, string zh) => IsChinese ? zh : en;
}
