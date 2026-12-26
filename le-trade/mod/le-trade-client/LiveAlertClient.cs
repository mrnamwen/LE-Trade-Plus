using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using LocalExile.Client.Sdk;
using LocalExile.Client.Sdk.Engine;

namespace LeTrade.Client;

/// <summary>One parsed SSE alert kept in the in-game ring buffer (F8 Alerts tab + Ctrl+Shift+T travel).</summary>
internal sealed record LiveAlert(string Kind, string Title, string Message, string? OfferId, DateTimeOffset At);

/// <summary>
/// Connects to LE.trade server's SSE endpoint (<c>/api/le/events/stream</c>) and surfaces:
///  - Live Search ("Whoop") matches via LECE <see cref="IToastService"/> + embedded <c>whoop.ogg</c>
///  - Craft Order / Wanted Buy Order / Bulk Liquidation / Merchant Tab sale notifications
/// NEVER auto-travels on alert: travel only happens when the player presses Ctrl+Shift+T or clicks Travel in F8 Alerts.
/// </summary>
internal sealed class LiveAlertClient : IDisposable
{
    const string WhoopPath = "Audio/Mods/le-trade-plus/whoop.ogg";
    const int MaxAlerts = 10;

    readonly IClientContext _context;
    readonly CancellationTokenSource _cts = new();
    readonly HttpClient _streamHttp = new() { Timeout = Timeout.InfiniteTimeSpan };
    readonly HttpClient _actionHttp = new() { Timeout = TimeSpan.FromSeconds(8) };
    readonly ConcurrentQueue<LiveAlert> _alerts = new();
    volatile LiveAlert? _lastWhoop;
    bool _whoopRegistered;

    public LiveAlertClient(IClientContext context)
    {
        _context = context;
        RegisterWhoopAudio();
        try
        {
            context.TrackDisposable(context.Game.Input.Keybinds.Register(
                "le-trade-plus.travel-last-whoop",
                ClientLocale.Pick("LE.trade travel to last live match", "LE.trade 传送到最新实时搜索匹配"),
                KeyChord.FromKey('T', KeyModifiers.Control | KeyModifiers.Shift),
                TravelLastWhoop,
                allowWhenTextInputFocused: false,
                suppressGameInput: true));
        }
        catch (Exception e) when (e is NotSupportedException or InvalidOperationException) { }
        _ = Task.Run(() => LoopAsync(_cts.Token));
    }

    public IReadOnlyList<LiveAlert> RecentAlerts => [.. _alerts.Reverse()];

    public void ClearAlerts()
    {
        while (_alerts.TryDequeue(out _)) { }
        _lastWhoop = null;
    }

    public void TravelLastWhoop()
    {
        var hit = _lastWhoop;
        if (hit?.OfferId is not { Length: > 0 } offerId)
        {
            ShowToast(ClientLocale.Pick("LE.trade", "LE.trade"), ClientLocale.Pick("No recent Live Search match to travel to.", "没有可传送的实时搜索匹配。"), ToastSeverity.Info);
            return;
        }
        _ = TravelToOfferAsync(offerId);
    }

    public async Task TravelToOfferAsync(string offerId)
    {
        string profile = ActiveCharacterName();
        if (profile.Length == 0)
        {
            ShowToast("LE.trade", ClientLocale.Pick("Enter the game with a character first.", "请先进入游戏选择角色。"), ToastSeverity.Warning);
            return;
        }
        try
        {
            using var ms = new MemoryStream();
            using (var w = new Utf8JsonWriter(ms))
            {
                w.WriteStartObject();
                w.WriteString("offerId", offerId);
                w.WriteEndObject();
            }
            using var body = new StringContent(Encoding.UTF8.GetString(ms.ToArray()), Encoding.UTF8);
            body.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            string url = $"{ServerAddress.Url}/api/le/profiles/{Uri.EscapeDataString(profile)}/travel";
            using var res = await _actionHttp.PostAsync(url, body).ConfigureAwait(false);
            if (res.IsSuccessStatusCode)
                ShowToast("LE.trade", ClientLocale.Pick("Travelling to seller's hideout...", "正在传送到卖家藏身处……"), ToastSeverity.Success);
            else
                ShowToast("LE.trade", ClientLocale.Pick($"Travel failed ({(int)res.StatusCode}).", $"传送失败（{(int)res.StatusCode}）。"), ToastSeverity.Error);
        }
        catch (Exception e)
        {
            ShowToast("LE.trade", ClientLocale.Pick("Travel failed: ", "传送失败：") + e.Message, ToastSeverity.Error);
        }
    }

    void RegisterWhoopAudio()
    {
        try
        {
            using var res = typeof(LiveAlertClient).Assembly.GetManifestResourceStream("whoop.ogg");
            if (res is null) return;
            byte[] bytes = new byte[res.Length];
            res.ReadExactly(bytes);
            _context.TrackDisposable(_context.Game.Files.RegisterVirtualFile(WhoopPath, bytes));
            _whoopRegistered = true;
        }
        catch (Exception e) when (e is NotSupportedException or InvalidOperationException or IOException)
        {
            _whoopRegistered = false;
        }
    }

    async Task LoopAsync(CancellationToken ct)
    {
        int backoffMs = 2000;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, ServerAddress.Url + "/api/le/events/stream");
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
                using var res = await _streamHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
                res.EnsureSuccessStatusCode();
                backoffMs = 2000;
                using var stream = await res.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
                using var reader = new StreamReader(stream, Encoding.UTF8);
                string? evType = null;
                while (!ct.IsCancellationRequested && await reader.ReadLineAsync(ct).ConfigureAwait(false) is { } line)
                {
                    if (line.StartsWith("event:", StringComparison.Ordinal))
                        evType = line[6..].Trim();
                    else if (line.StartsWith("data:", StringComparison.Ordinal))
                    {
                        HandleEvent(evType ?? "", line[5..].Trim());
                        evType = null;
                    }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch
            {
                try { await Task.Delay(backoffMs, ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { return; }
                backoffMs = Math.Min(15_000, backoffMs * 2);
            }
        }
    }

    /// <summary>Parses a single SSE JSON envelope (exposed internally for unit tests).</summary>
    internal static LiveAlert? ParseEnvelope(string eventType, string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            string type = root.TryGetProperty("type", out var tp) && tp.ValueKind == JsonValueKind.String ? tp.GetString() ?? eventType : eventType;
            if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object) return null;

            string Str(string k) => data.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
            if (type == "live_match")
            {
                string searchName = Str("searchName");
                string itemName = Str("itemName");
                string seller = Str("seller");
                string offerId = Str("offerId");
                string priceText = "";
                if (data.TryGetProperty("price", out var pr) && pr.ValueKind == JsonValueKind.Object)
                {
                    double amt = pr.TryGetProperty("amount", out var a) && a.ValueKind == JsonValueKind.Number ? a.GetDouble() : 0;
                    string cur = pr.TryGetProperty("currency", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() ?? "" : "";
                    priceText = $"{amt:0.#} {cur}";
                }
                return new LiveAlert(
                    "live_match",
                    $"[Live] {searchName}",
                    $"{itemName} — {priceText} ({seller})  [Ctrl+Shift+T]",
                    offerId.Length > 0 ? offerId : null,
                    DateTimeOffset.UtcNow);
            }
            string msg = Str("message");
            if (type == "merchant_sale" && msg.Length == 0)
                msg = $"{Str("itemName")} sold for {Str("priceText")} ({Str("buyer")})";
            if (msg.Length == 0) return null;
            string title = type switch
            {
                "craft_order" => ClientLocale.Pick("LE.trade Craft Order", "LE.trade 制造订单"),
                "wanted_order" => ClientLocale.Pick("LE.trade Wanted Order", "LE.trade 求购订单"),
                "liquidation" => ClientLocale.Pick("LE.trade Liquidation", "LE.trade 批量清仓"),
                "merchant_sale" => ClientLocale.Pick("LE.trade Sale", "LE.trade 成交"),
                _ => "LE.trade",
            };
            return new LiveAlert(type, title, msg, null, DateTimeOffset.UtcNow);
        }
        catch (JsonException) { return null; }
    }

    void HandleEvent(string eventType, string json)
    {
        var alert = ParseEnvelope(eventType, json);
        if (alert is null) return;
        _alerts.Enqueue(alert);
        while (_alerts.Count > MaxAlerts) _alerts.TryDequeue(out _);

        if (alert.Kind == "live_match")
        {
            _lastWhoop = alert;
            if (ClientSettings.LiveSearchToasts)
            {
                ShowToast(alert.Title, alert.Message, ToastSeverity.Success);
                if (ClientSettings.LiveSearchSound && _whoopRegistered)
                {
                    _context.Scheduler.RunOnGameThread(() =>
                    {
                        try { _context.Game.Audio.PlaySoundFile(WhoopPath, ClientSettings.LiveSearchVolume); }
                        catch { }
                    });
                }
            }
        }
        else if (ClientSettings.OrderAndSaleToasts)
        {
            ShowToast(alert.Title, alert.Message, ToastSeverity.Info);
        }
    }

    void ShowToast(string title, string message, ToastSeverity severity)
    {
        var duration = TimeSpan.FromSeconds(ClientSettings.ToastDurationSeconds);
        _context.Scheduler.RunOnGameThread(() =>
        {
            try { _context.Game.Toasts.Show(title, message, severity, duration); }
            catch { }
        });
    }

    string ActiveCharacterName()
    {
        try { return _context.Game.Player.GetIdentity(0)?.CharacterName ?? ""; }
        catch { return ""; }
    }

    public void Dispose()
    {
        _cts.Cancel();
        _cts.Dispose();
        _streamHttp.Dispose();
        _actionHttp.Dispose();
    }
}
