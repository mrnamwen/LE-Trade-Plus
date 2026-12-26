namespace LeTrade.Bridge;

/// <summary>
/// Resolves whether in-game bridge text and Trade Market data labels should be Simplified Chinese.
/// Setting values: <c>"auto"</c> (follows the LECE client's <c>ActiveLanguage</c> recorded in
/// <see cref="BridgePaths.ClientLanguageFile"/>), <c>"en"</c> (always English), or <c>"zh"</c> (always Chinese).
/// </summary>
internal static class BridgeLocale
{
    public static bool IsChinese(string? setting)
    {
        string mode = (setting ?? "auto").Trim().ToLowerInvariant();
        if (mode is "zh" or "zh-cn" or "cn" or "chinese") return true;
        if (mode is "en" or "english") return false;
        try
        {
            if (File.Exists(BridgePaths.ClientLanguageFile))
            {
                string lang = File.ReadAllText(BridgePaths.ClientLanguageFile).Trim();
                return lang.Contains("Chinese", StringComparison.OrdinalIgnoreCase)
                    || lang.StartsWith("zh", StringComparison.OrdinalIgnoreCase);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return false;
    }

    public static string Pick(bool zh, string en, string zhText) => zh ? zhText : en;
}
