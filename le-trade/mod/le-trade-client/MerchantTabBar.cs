using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using LocalExile.Client.Sdk;
using LocalExile.Client.Sdk.Engine;

namespace LeTrade.Client;

/// <summary>
/// Compact docked toolbars on LECE 1.9.0 panels:
///  - Beside Merchant Tab (<see cref="GamePanel.TradeStash"/>): one-click "Autoprice Unpriced" & two-click "Reprice Tab"
///  - Beside Personal Stash (<see cref="GamePanel.Stash"/>): "Liquidate Tab..." modal with all 4 tiers (85% / 90% / 94% / 100%)
/// </summary>
internal sealed class MerchantTabBar : IDisposable
{
    readonly IClientContext _context;
    readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(15) };
    bool _tradeOpen, _stashOpen;
    int? _activeTab;
    bool _confirmReprice;
    bool _liqModalOpen;
    string _liqTier = "instant";
    volatile string? _liqPreviewText;
    volatile int _liqPreviewCount;
    volatile bool _busy;

    public MerchantTabBar(IClientContext context)
    {
        _context = context;
        try
        {
            var screens = context.Game.Screens;
            screens.ScreenChanged += OnScreenChanged;
            screens.ActiveStashTabChanged += OnTabChanged;
            _tradeOpen = screens.IsPanelOpen(GamePanel.TradeStash);
            _stashOpen = screens.IsPanelOpen(GamePanel.Stash);
            context.TrackDisposable(new Unsubscriber(() =>
            {
                screens.ScreenChanged -= OnScreenChanged;
                screens.ActiveStashTabChanged -= OnTabChanged;
            }));
        }
        catch (Exception e) when (e is NotSupportedException or InvalidOperationException) { }

        try
        {
            context.TrackDisposable(context.Game.Input.Keybinds.Register(
                "le-trade-plus.autoprice-tab",
                ClientLocale.Pick("LE.trade autoprice Merchant Tab", "LE.trade 一键定价商贩页"),
                KeyChord.FromKey('P', KeyModifiers.Control | KeyModifiers.Shift),
                () => _ = AutopriceAsync("unpriced"),
                allowWhenTextInputFocused: false,
                suppressGameInput: true));
        }
        catch (Exception e) when (e is NotSupportedException or InvalidOperationException) { }

        context.TrackDisposable(context.Game.Overlay.RegisterRenderer("le-trade-plus.tabbar", Draw, priority: 48, drawWhenHidden: true));
    }

    void OnScreenChanged(ScreenChangedEventArgs e)
    {
        if (e.Panel == GamePanel.TradeStash) { _tradeOpen = e.IsOpen; if (!e.IsOpen) _confirmReprice = false; }
        if (e.Panel == GamePanel.Stash) { _stashOpen = e.IsOpen; if (!e.IsOpen) _liqModalOpen = false; }
    }

    void OnTabChanged(ActiveStashTabChangedEventArgs e)
    {
        _activeTab = e.Current?.Index;
        _confirmReprice = false;
        if (_liqModalOpen) _ = FetchLiquidatePreviewAsync();
    }

    void Draw(IOverlayDraw ui)
    {
        if (_tradeOpen) DrawMerchantToolbar(ui);
        if (_stashOpen) DrawStashToolbar(ui);
        if (_liqModalOpen) DrawLiquidateModal(ui);
    }

    void DrawMerchantToolbar(IOverlayDraw ui)
    {
        float x = 16 * ui.Scale, y = 140 * ui.Scale;
        try
        {
            if (_context.Game.Screens.TryGetPanelExteriorBounds(GamePanel.TradeStash, out var b))
            {
                x = b.X + b.Width + 8 * ui.Scale;
                y = b.Y;
            }
        }
        catch { }
        ui.SetNextWindowPos(x, y, OverlayCond.Always, 0f, 0f);
        bool open = true;
        if (ui.BeginWindow("###le-trade-plus.merchant-bar", ref open,
            OverlayWindowFlags.AlwaysAutoResize | OverlayWindowFlags.NoTitleBar | OverlayWindowFlags.NoSavedSettings | OverlayWindowFlags.NoFocusOnAppearing))
        {
            int pct = ClientSettings.AutopriceDiscountPct;
            ui.TextDisabled(ClientLocale.Pick($"LE.trade ({pct}%)", $"LE.trade（{pct}%）"));
            if (ui.Button(ClientLocale.Pick("Autoprice Unpriced", "一键定价未标价")) && !_busy)
                _ = AutopriceAsync("unpriced");
            string repriceLabel = _confirmReprice
                ? ClientLocale.Pick("Confirm Reprice Tab", "再次点击确认重定整页")
                : ClientLocale.Pick("Reprice Tab", "重定整页价格");
            if (ui.Button(repriceLabel) && !_busy)
            {
                if (_confirmReprice) { _confirmReprice = false; _ = AutopriceAsync("all"); }
                else _confirmReprice = true;
            }
        }
        ui.EndWindow();
    }

    void DrawStashToolbar(IOverlayDraw ui)
    {
        float x = 16 * ui.Scale, y = 210 * ui.Scale;
        try
        {
            if (_context.Game.Screens.TryGetPanelExteriorBounds(GamePanel.Stash, out var b))
            {
                x = b.X + b.Width + 8 * ui.Scale;
                y = b.Y;
            }
        }
        catch { }
        ui.SetNextWindowPos(x, y, OverlayCond.Always, 0f, 0f);
        bool open = true;
        if (ui.BeginWindow("###le-trade-plus.stash-bar", ref open,
            OverlayWindowFlags.AlwaysAutoResize | OverlayWindowFlags.NoTitleBar | OverlayWindowFlags.NoSavedSettings | OverlayWindowFlags.NoFocusOnAppearing))
        {
            if (ui.Button(ClientLocale.Pick("Liquidate Tab...", "批量清仓此页…")))
            {
                _liqModalOpen = !_liqModalOpen;
                if (_liqModalOpen) _ = FetchLiquidatePreviewAsync();
            }
        }
        ui.EndWindow();
    }

    void DrawLiquidateModal(IOverlayDraw ui)
    {
        ui.SetNextWindowSize(360 * ui.Scale, 0);
        if (ui.BeginWindow(ClientLocale.Pick("Liquidate Active Tab###le-trade-plus.liq", "批量清仓当前仓库页###le-trade-plus.liq"), ref _liqModalOpen,
            OverlayWindowFlags.AlwaysAutoResize | OverlayWindowFlags.NoSavedSettings))
        {
            foreach (var (id, label) in new[]
            {
                ("instant", ClientLocale.Pick("Instant (85% · now)", "即时 (85% · 立即到账)")),
                ("standard", ClientLocale.Pick("Standard (90% · 2-5m)", "标准 (90% · 2-5分钟)")),
                ("patient", ClientLocale.Pick("Patient (94% · 10-25m)", "耐心 (94% · 10-25分钟)")),
                ("consignment", ClientLocale.Pick("Consignment (100% · 30-45m)", "寄售 (100% · 30-45分钟)")),
            })
            {
                if (ui.Selectable(label, _liqTier == id))
                {
                    _liqTier = id;
                    _ = FetchLiquidatePreviewAsync();
                }
            }
            ui.Separator();
            ui.TextWrapped(_liqPreviewText ?? ClientLocale.Pick("Loading preview...", "正在加载预览……"));
            if (_liqPreviewCount > 0 && ui.Button(ClientLocale.Pick("Confirm Liquidate", "确认清仓")) && !_busy)
                _ = ExecuteLiquidateAsync();
        }
        ui.EndWindow();
    }

    async Task AutopriceAsync(string mode)
    {
        string profile = ActiveCharacterName();
        if (profile.Length == 0) { Toast(ClientLocale.Pick("Enter game first.", "请先进入游戏。"), ToastSeverity.Warning); return; }
        _busy = true;
        try
        {
            using var ms = new MemoryStream();
            using (var w = new Utf8JsonWriter(ms))
            {
                w.WriteStartObject();
                if (_activeTab is int t) w.WriteNumber("tab", t);
                w.WriteString("mode", mode);
                w.WriteNumber("factor", ClientSettings.AutopriceDiscountPct / 100.0);
                w.WriteEndObject();
            }
            using var body = new StringContent(Encoding.UTF8.GetString(ms.ToArray()), Encoding.UTF8);
            body.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            // The toolbar has its own HTTP client. Use the same in-game sign-in as the web UI
            // before posting to the profile route, including after a character switch.
            string server = ServerAddress.Url;
            using var identity = await _http.GetAsync($"{server}/api/le/whoami").ConfigureAwait(false);
            identity.EnsureSuccessStatusCode();
            using var res = await _http.PostAsync($"{server}/api/le/profiles/{Uri.EscapeDataString(profile)}/merchant/autoprice", body).ConfigureAwait(false);
            string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
            using var doc = JsonDocument.Parse(text);
            string msg = doc.RootElement.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() ?? "" : doc.RootElement.TryGetProperty("error", out var e) ? e.GetString() ?? "" : $"HTTP {(int)res.StatusCode}";
            Toast(msg, res.IsSuccessStatusCode ? ToastSeverity.Success : ToastSeverity.Error);
        }
        catch (Exception ex) { Toast(ex.Message, ToastSeverity.Error); }
        finally { _busy = false; }
    }

    async Task FetchLiquidatePreviewAsync()
    {
        string profile = ActiveCharacterName();
        if (profile.Length == 0 || _activeTab is not int tab)
        {
            _liqPreviewCount = 0;
            _liqPreviewText = ClientLocale.Pick("Select a personal stash tab first.", "请先选择一个个人仓库页。");
            return;
        }
        try
        {
            using var body = new StringContent(WriteLiquidateBody(tab, _liqTier), Encoding.UTF8);
            body.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            using var res = await _http.PostAsync($"{ServerAddress.Url}/api/le/wealth/{Uri.EscapeDataString(profile)}/liquidate/preview", body).ConfigureAwait(false);
            string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
            using var doc = JsonDocument.Parse(text);
            if (!res.IsSuccessStatusCode)
            {
                _liqPreviewCount = 0;
                _liqPreviewText = doc.RootElement.TryGetProperty("error", out var e) ? e.GetString() : $"HTTP {(int)res.StatusCode}";
                return;
            }
            int count = doc.RootElement.TryGetProperty("lines", out var l) ? l.GetArrayLength() : 0;
            string payout = doc.RootElement.TryGetProperty("payoutText", out var p) ? p.GetString() ?? "0c" : "0c";
            _liqPreviewCount = count;
            _liqPreviewText = count == 0
                ? ClientLocale.Pick("No eligible stackables in this tab (raw currency excluded).", "此页没有可清仓的堆叠物品（已默认排除基础通货）。")
                : ClientLocale.Pick($"{count} item type(s) -> {payout} (raw currency excluded)", $"{count} 种物品 → {payout}（已排除基础通货）");
        }
        catch (Exception ex) { _liqPreviewCount = 0; _liqPreviewText = ex.Message; }
    }

    async Task ExecuteLiquidateAsync()
    {
        string profile = ActiveCharacterName();
        if (profile.Length == 0 || _activeTab is not int tab) return;
        _busy = true;
        try
        {
            using var body = new StringContent(WriteLiquidateBody(tab, _liqTier), Encoding.UTF8);
            body.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            using var res = await _http.PostAsync($"{ServerAddress.Url}/api/le/wealth/{Uri.EscapeDataString(profile)}/liquidate", body).ConfigureAwait(false);
            string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
            using var doc = JsonDocument.Parse(text);
            string msg = doc.RootElement.TryGetProperty("message", out var m) ? m.GetString() ?? "" : doc.RootElement.TryGetProperty("error", out var e) ? e.GetString() ?? "" : $"HTTP {(int)res.StatusCode}";
            Toast(msg, res.IsSuccessStatusCode ? ToastSeverity.Success : ToastSeverity.Error);
            if (res.IsSuccessStatusCode) _liqModalOpen = false;
        }
        catch (Exception ex) { Toast(ex.Message, ToastSeverity.Error); }
        finally { _busy = false; }
    }

    static string WriteLiquidateBody(int tab, string tier)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteStartArray("tabIds"); w.WriteNumberValue(tab); w.WriteEndArray();
            w.WriteString("tier", tier);
            w.WriteBoolean("includeRawCurrency", false);
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    string ActiveCharacterName() { try { return _context.Game.Player.GetIdentity(0)?.CharacterName ?? ""; } catch { return ""; } }

    void Toast(string message, ToastSeverity severity)
    {
        _context.Scheduler.RunOnGameThread(() =>
        {
            try { _context.Game.Toasts.Show("LE.trade", message, severity, TimeSpan.FromSeconds(ClientSettings.ToastDurationSeconds)); }
            catch { }
        });
    }

    public void Dispose() => _http.Dispose();

    sealed class Unsubscriber(Action dispose) : IDisposable { public void Dispose() => dispose(); }
}
