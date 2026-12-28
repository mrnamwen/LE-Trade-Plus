using System.Diagnostics;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using LocalExile.Client.Sdk;
using LocalExile.Client.Sdk.Engine;

namespace LeTrade.Client;

/// <summary>
/// The price check (Ctrl+D over an item, Ctrl+Alt+D keeps it open) in LECE's ImGui overlay: the LE.trade Fair Value, the mods
/// as search filters and the cheapest offers. It copies the item under the mouse with the game's own Ctrl+C, gives the
/// clipboard its text back and asks the LE.trade server. Both keys are in LECE's keybind registry, so they can be rebound.
/// Until 0.4.8 a program of its own (le-trade-overlay.exe) drew this; the LocalExile Archives take no programs.
/// </summary>
sealed class PriceCheckWindow : IDisposable
{
    const int VkEscape = 0x1B;
    const long CopyTimeoutMs = 800, RefilterDelayMs = 180;

    readonly IClientContext _context;
    readonly IOverlayService _overlay;
    readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(10) };

    // Game thread only (keys and frames).
    bool _open, _pinned, _entered, _hasCardRect;
    float _cardLeft, _cardTop, _cardRight, _cardBottom;
    (int X, int Y) _origin;
    string? _clipboardBefore;
    long _copyUntil, _refilterAt, _placedUntil;
    int _checkSeq, _searchSeq;

    // Written by the HTTP tasks, read on the game thread: replaced whole.
    volatile PriceCheckCard? _card;
    volatile string? _error;

    readonly Action<bool> _sendCopy;

    /// <param name="sendCopy">Presses Ctrl+C (true: the player holds Ctrl already); a test passes its own, so it presses no
    /// keys on the machine it runs on.</param>
    public PriceCheckWindow(IClientContext context, Action<bool>? sendCopy = null)
    {
        _context = context;
        _overlay = context.Game.Overlay;
        _sendCopy = sendCopy ?? SendCopyToGame;
        var input = context.Game.Input;
        // Also while a text field has the focus: the stash search keeps it after a search, and Ctrl+D types nothing.
        context.TrackDisposable(input.Keybinds.Register("le-trade-plus.price-check", ClientLocale.Pick("LE.trade price check", "LE.trade 价格查询"), KeyChord.FromKey('D', KeyModifiers.Control),
            () => Copy(pin: false), allowWhenTextInputFocused: true, suppressGameInput: true));
        context.TrackDisposable(input.Keybinds.Register("le-trade-plus.price-check-pinned", ClientLocale.Pick("LE.trade price check, stays open", "LE.trade 价格查询（保持打开）"),
            KeyChord.FromKey('D', KeyModifiers.Control | KeyModifiers.Alt), () => Copy(pin: true), allowWhenTextInputFocused: true, suppressGameInput: true));
        context.TrackDisposable(input.OnKey(OnKey, allowWhenTextInputFocused: true));
        _overlay.ShortcutPressed += OnShortcut;
        context.TrackDisposable(_overlay.RegisterRenderer("le-trade-plus.price-check", Frame, priority: 51, drawWhenHidden: true));
        _context.Logger.Info("price check ready (Ctrl+D / Ctrl+Alt+D)");
    }

    public void Dispose()
    {
        _overlay.ShortcutPressed -= OnShortcut;
        if (_copyUntil != 0) RestoreClipboard();
        _http.Dispose();
    }

    // Esc closes the card and stays out of the game (which would open its menu). It comes as a key while the game has the
    // keyboard, as LECE's shortcut while the card has it.
    void OnKey(KeyEventArgs e)
    {
        if (!_open || !e.IsDown || e.VirtualKey != VkEscape) return;
        Close();
        e.Handled = true;
    }

    void OnShortcut(OverlayShortcut s) { if (s == OverlayShortcut.Escape) Close(); }

    void Close()
    {
        _open = _pinned = _hasCardRect = false;
        _card = null;
        _error = null;
        _refilterAt = 0;
        _checkSeq++; // an answer still on its way is dropped
    }

    // ---- the item under the mouse ----

    void Copy(bool pin)
    {
        long now = Environment.TickCount64;
        if (_copyUntil != 0)
        {
            if (now < _copyUntil) return;
            // Previous copy timed out while Frame() was paused/stalled: recover instead of deadlocking until restart.
            _copyUntil = 0;
            RestoreClipboard();
        }
        var clipboard = _context.Game.Clipboard;
        try
        {
            _clipboardBefore = clipboard.GetText();
            clipboard.SetText(""); // so the same item copied again is seen as new
        }
        catch (Exception e) { _context.Logger.Warn($"price check: clipboard busy: {e.Message}"); return; }
        Close();
        _pinned = pin;
        _origin = _context.Game.Input.MousePosition;
        _copyUntil = now + CopyTimeoutMs;
        try { _sendCopy((_context.Game.Input.ActiveModifiers & KeyModifiers.Control) != 0); }
        catch (Exception e)
        {
            _context.Logger.Warn($"price check: copy trigger failed: {e.Message}");
            _copyUntil = 0;
            RestoreClipboard();
        }
    }

    /// <summary>The game writes the clipboard a few frames after the key.</summary>
    void PollClipboard()
    {
        string? text = null;
        try { text = _context.Game.Clipboard.GetText(); }
        catch (Exception e)
        {
            _context.Logger.Warn($"price check: clipboard read failed: {e.Message}");
            if (Environment.TickCount64 < _copyUntil) return;
        }
        bool item = IsItemText(text);
        if (!item && Environment.TickCount64 < _copyUntil) return;
        _copyUntil = 0;
        RestoreClipboard();
        _open = true;
        _entered = false;
        _hasCardRect = false;
        _placedUntil = long.MaxValue;
        if (item) _ = Check(text!, ++_checkSeq);
        else _error = ClientLocale.Pick("No item under the mouse.", "鼠标下没有物品。");
    }

    void RestoreClipboard()
    {
        if (_clipboardBefore is { Length: > 0 } before)
            try { _context.Game.Clipboard.SetText(before); }
            catch (Exception e) { _context.Logger.Warn($"price check: clipboard not restored: {e.Message}"); }
        _clipboardBefore = null;
    }

    internal static bool IsItemText(string? t) =>
        t?.TrimStart() is { } s
        && (s.StartsWith("Item Class: ", StringComparison.Ordinal)
            || s.StartsWith("Rarity: ", StringComparison.Ordinal)
            || s.StartsWith("Класс предмета: ", StringComparison.Ordinal)
            || s.StartsWith("Редкость: ", StringComparison.Ordinal)
            || s.StartsWith("物品类: ", StringComparison.Ordinal)
            || s.StartsWith("物品类别: ", StringComparison.Ordinal)
            || s.StartsWith("稀 有 度: ", StringComparison.Ordinal)
            || s.StartsWith("稀有度: ", StringComparison.Ordinal))
        && s.Contains("--------", StringComparison.Ordinal);

    // ---- the server ----

    async Task Check(string itemText, int seq)
    {
        try
        {
            using var ms = new MemoryStream();
            using (var w = new Utf8JsonWriter(ms)) { w.WriteStartObject(); w.WriteString("rawText", itemText); w.WriteEndObject(); }
            using var doc = await Post("/api/le/price-check", Encoding.UTF8.GetString(ms.ToArray())).ConfigureAwait(false);
            var card = PriceCheckCard.Parse(doc.RootElement);
            if (seq == _checkSeq) { _card = card; _placedUntil = Environment.TickCount64 + 250; }
        }
        catch (Exception e) { if (seq == _checkSeq) _error = e is HttpRequestException { StatusCode: null } or TaskCanceledException ? ClientLocale.Pick("LE.trade is not reachable (is the market running?)", "无法连接 LE.trade（市场服务是否正在运行？）") : e.Message; }
    }

    async Task Search(PriceCheckCard card, string body, int seq)
    {
        try
        {
            using var doc = await Post("/api/le/price-check/listings", body).ConfigureAwait(false);
            if (seq == _searchSeq) { card.Listings = PriceCheckCard.ReadListings(doc.RootElement, DateTimeOffset.UtcNow); _error = null; }
        }
        catch (Exception e) { if (seq == _searchSeq && _card == card) _error = ClientLocale.Pick("search failed: ", "搜索失败：") + e.Message; }
    }

    async Task<JsonDocument> Post(string path, string json)
    {
        using var body = new StringContent(json, Encoding.UTF8);
        body.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        using var res = await _http.PostAsync(ServerAddress.Url + path, body).ConfigureAwait(false);
        string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
        if (res.IsSuccessStatusCode) return JsonDocument.Parse(text);
        string? why = null;
        try
        {
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.TryGetProperty("error", out var e)) why = e.ValueKind == JsonValueKind.Object && e.TryGetProperty("message", out var m) ? m.GetString() : e.ToString();
        }
        catch (JsonException) { }
        throw new HttpRequestException(why ?? ClientLocale.Pick($"LE.trade answered {(int)res.StatusCode}", $"LE.trade 返回错误码 {(int)res.StatusCode}"), null, res.StatusCode);
    }

    void OpenOnSite(string searchId)
    {
        string url = $"{ServerAddress.Url}/trade/search/Allflame/{Uri.EscapeDataString(searchId)}";
        _ = Task.Run(() =>
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })?.Dispose(); }
            catch (Exception e) { _error = ClientLocale.Pick("The browser did not open: ", "无法打开浏览器：") + e.Message; }
        });
    }

    // ---- the card ----

    static uint Rgb(int rgb) => 0xFF000000u | (uint)((rgb & 0xFF) << 16) | (uint)(rgb & 0xFF00) | (uint)((rgb >> 16) & 0xFF);
    static readonly uint Gold = Rgb(0xE5C07B), Dim = Rgb(0x8C8A82), Red = Rgb(0xE07070), Orange = Rgb(0xD9A441), Green = Rgb(0x66CC66),
        Blue = Rgb(0x8888FF), Grey = Rgb(0x9AA0B8), White = Rgb(0xE8E4DA);
    // frameType: normal, magic, rare, unique, gem, currency.
    static readonly uint[] Rarity = [Rgb(0xC8C8C8), Rgb(0x8888FF), Rgb(0xFFFF77), Rgb(0xAF6025), Rgb(0x1BA29B), Rgb(0xAA9E82)];

    void Frame(IOverlayDraw ui)
    {
        if (_copyUntil != 0) PollClipboard();
        if (!_open) return;
        if (!_pinned && MouseLeft(ui)) { Close(); return; }
        var card = _card;
        if (card is not null && _refilterAt != 0 && Environment.TickCount64 >= _refilterAt)
        {
            _refilterAt = 0;
            _ = Search(card, card.EditedSearch(), ++_searchSeq);
        }

        bool cjkFontPushed = ClientLocale.IsChinese && OverlayCjkFont.Push(ui);
        try
        {
            Place(ui);
            bool open = true;
            if (ui.BeginWindow(ClientLocale.Pick("LE.trade price check###le-trade-plus.price-check", "LE.trade 价格查询###le-trade-plus.price-check"), ref open,
                OverlayWindowFlags.AlwaysAutoResize | OverlayWindowFlags.NoSavedSettings | OverlayWindowFlags.NoFocusOnAppearing | OverlayWindowFlags.NoCollapse))
                Draw(ui, card);
            ui.EndWindow();
            if (!open) Close();
        }
        finally
        {
            OverlayCjkFont.Pop(ui, cjkFontPushed);
        }
    }

    /// <summary>The mouse went into the card and out again, or well away from where the key was pressed.</summary>
    bool MouseLeft(IOverlayDraw ui)
    {
        var (x, y) = _context.Game.Input.MousePosition;
        if (ui.State.WantCaptureMouse)
        {
            float pad = 24 * ui.Scale;
            bool insideCard = !_hasCardRect
                || (x >= _cardLeft - pad && x <= _cardRight + pad && y >= _cardTop - pad && y <= _cardBottom + pad);
            if (insideCard) { _entered = true; return false; }
        }
        double away = 140 * ui.Scale, dx = x - _origin.X, dy = y - _origin.Y;
        return _entered || dx * dx + dy * dy > away * away;
    }

    /// <summary>Beside the mouse on the side with more room, never over the screen's edge. A pinned card keeps the place the
    /// player drags it to once its answer is drawn.</summary>
    void Place(IOverlayDraw ui)
    {
        float s = ui.Scale, width = 470 * s, gap = 16 * s, w = Math.Max(ui.State.DisplayWidth, 640), h = Math.Max(ui.State.DisplayHeight, 480);
        bool left = _origin.X + gap + width > w, up = _origin.Y > h / 2;
        float y = Math.Clamp(_origin.Y + (up ? 40 : -40) * s, 0, h);
        float px = Math.Clamp(_origin.X + (left ? -gap : gap), left ? Math.Min(width, w) : 0, w);
        float maxH = up ? y : h - y;
        _cardLeft = left ? px - width : px;
        _cardRight = _cardLeft + width;
        _cardTop = up ? Math.Max(0, y - maxH) : y;
        _cardBottom = up ? y : Math.Min(h, y + maxH);
        _hasCardRect = true;
        ui.SetNextWindowPos(px, y,
            !_pinned || Environment.TickCount64 < _placedUntil ? OverlayCond.Always : OverlayCond.Appearing, left ? 1f : 0f, up ? 1f : 0f);
        ui.SetNextWindowSizeConstraints(width, 0, width, maxH);
        ui.SetNextWindowBgAlpha(0.96f);
    }

    void Draw(IOverlayDraw ui, PriceCheckCard? card)
    {
        ui.Checkbox(ClientLocale.Pick("Keep open", "保持窗口打开"), ref _pinned);
        if (_error is { } error) ui.TextWrapped(error, Red);
        if (card is null) { if (_error is null) ui.TextDisabled(ClientLocale.Pick("Checking ...", "查询中……")); return; }

        ui.TextWrapped(card.Title, card.Kind == "currency" ? Rarity[5] : card.FrameType >= 0 && card.FrameType < Rarity.Length ? Rarity[card.FrameType] : White);
        ui.Separator();
        Price(ui, card);
        if (ClientSettings.ShowTimelessSummary && card.Timeless is { } ts) Timeless(ui, ts);
        if (ClientSettings.ShowTimelessSummary && card.Cluster is { } cl) Cluster(ui, cl);
        if (card.Trend is { } trend) Trend(ui, card, trend);
        if (card.Craft is { } craft) Craft(ui, card, craft);
        foreach (var (text, deadly) in card.Warnings) ui.TextWrapped(text, deadly ? Red : Orange);
        if (card.Kind == "map" && card.Warnings.Count == 0) ui.TextColored(Green, ClientLocale.Pick("No dangerous map mods.", "没有危险的地图词缀。"));
        if (card.Filters.Count > 0) Filters(ui, card);
        if (card.Relaxed.Count > 0) ui.TextWrapped(ClientLocale.Pick("No offers as copied, so: ", "没有可复制的报价，因此：") + string.Join("; ", card.Relaxed), Orange);
        if (card.Listings is { } listings) Listings(ui, listings);
        foreach (string line in card.Unmatched) ui.TextWrapped("? " + line, Dim);

        ui.Separator();
        if (card.Listings is { SearchId.Length: > 0 } l)
        {
            if (ui.Button(ClientLocale.Pick("Open on LE.trade", "在 LE.trade 上打开"))) OpenOnSite(l.SearchId);
            ui.SameLine();
        }
        ui.TextDisabled(ClientLocale.Pick(
            FormattableString.Invariant($"league day {card.LeagueDay:0.0}"),
            FormattableString.Invariant($"赛季第 {card.LeagueDay:0.0} 天")));
    }

    static void Price(IOverlayDraw ui, PriceCheckCard card)
    {
        if (card.Kind != "map" || card.FairChaos is not null)
        {
            ui.Text(ClientLocale.Pick("LE.trade Fair Value", "LE.trade 公允估值"));
            ui.SameLine();
            ui.TextColored(Gold, card.Money(card.FairChaos));
            if (card.FairChaos is { } chaos && chaos >= Math.Max(card.Divine, 1)) { ui.SameLine(); ui.TextDisabled(FormattableString.Invariant($"{chaos:0} {ClientLocale.Pick("c", "混沌石")}")); }
        }
        if (card.Stack is { } stack) ui.TextDisabled(stack);
        else if (card.Listings is { } l) ui.Text(ClientLocale.Pick(
            $"Cheapest listed: {card.Money(l.CheapestChaos)}, {l.Total} on the market",
            $"最低挂单：{card.Money(l.CheapestChaos)}，市场共 {l.Total} 件"));
        if (card.Message is { } message && card.Kind != "map") ui.TextWrapped(message, Dim);
    }

    static void Timeless(IOverlayDraw ui, CardTimeless ts)
    {
        string rank = ts.SeedPercentile is { } pct
            ? ClientLocale.Pick(FormattableString.Invariant($" · Top {Math.Max(0.1, (1 - pct) * 100):0.0}%"), FormattableString.Invariant($" · 前 {Math.Max(0.1, (1 - pct) * 100):0.0}%"))
            : "";
        ui.TextColored(Gold, $"{ts.Conqueror} -> {ts.Keystone}{rank}");
        if (ts.BestSocket is { Length: > 0 } sock)
            ui.TextDisabled(ClientLocale.Pick($"Best socket: {sock} ({ts.Buyers}/{ts.Builds} builds)", $"最佳插槽：{sock}（{ts.Buyers}/{ts.Builds} 流派）"));
        if (ts.Highlights.Count > 0)
            ui.TextWrapped(string.Join(", ", ts.Highlights), Blue);
    }

    static void Cluster(IOverlayDraw ui, CardCluster cl)
    {
        ui.TextColored(Rgb(0x1BA29B), ClientLocale.Pick(
            $"{cl.Size} Cluster · {cl.Passives} passives · {cl.IlvlTier}",
            $"{cl.Size} 星团 · {cl.Passives} 天赋点 · {cl.IlvlTier}"));
        if (cl.Notables.Count > 0)
            ui.TextWrapped(string.Join(", ", cl.Notables), Blue);
    }

    static void Trend(IOverlayDraw ui, PriceCheckCard card, CardTrend t)
    {
        float w = 120 * ui.Scale, h = 28 * ui.Scale, lo = t.Points.Min(), hi = t.Points.Max();
        float X(int i) => i * w / (t.Points.Length - 1);
        float Y(float v) => hi > lo ? h - 2 - (v - lo) / (hi - lo) * (h - 4) : h / 2;
        ui.BeginCanvas("trend", w, h, 0);
        for (int i = 1; i < t.Points.Length; i++) ui.CanvasLine(X(i - 1), Y(t.Points[i - 1]), X(i), Y(t.Points[i]), Gold, 1.5f);
        ui.EndCanvas();
        ui.SameLine();
        ui.BeginGroup();
        ui.Text(ClientLocale.Pick($"{t.Label}: {card.Money(t.Last)}", $"价格走势 · {t.Label}：{card.Money(t.Last)}"));
        ui.TextColored(t.Change > 0 ? Green : t.Change < 0 ? Red : Dim, ClientLocale.Pick(
            FormattableString.Invariant($"{t.Change:+0;-0;0} % in {t.Days}d"),
            FormattableString.Invariant($"{t.Change:+0;-0;0}%（{t.Days} 天内）")));
        ui.EndGroup();
    }

    static void Craft(IOverlayDraw ui, PriceCheckCard card, CardCraft craft)
    {
        ui.Text(craft.Summary);
        if (craft.Dead > 0) { ui.SameLine(); ui.TextColored(Red, ClientLocale.Pick($"{craft.Dead} dead", $"无效词缀 {craft.Dead} 条")); }
        if (card.Approximate) { ui.SameLine(); ui.TextColored(Orange, ClientLocale.Pick("approximate", "近似值")); }
        if (craft.Path is { } path) ui.TextWrapped(ClientLocale.Pick("Cheapest craft: ", "最便宜的制作：") + path, Dim);
        if (craft.NotInLocalExile is { } missing) ui.TextWrapped(ClientLocale.Pick("Not in LocalExile yet: ", "LocalExile 尚未支持：") + missing, Orange);
        if (craft.Formula.Count == 0) return;
        // The content always goes out: LECE skips a closed header's natively.
        ui.BeginCollapsingHeader(ClientLocale.Pick("Price formula", "价格计算公式"));
        foreach (string line in craft.Formula) ui.TextWrapped(line, Dim);
        ui.EndCollapsingHeader();
    }

    void Filters(IOverlayDraw ui, PriceCheckCard card)
    {
        float s = ui.Scale;
        bool changed = false;
        ui.BeginTable("filters", 3, OverlayTableFlags.None);
        ui.TableSetupColumn(ClientLocale.Pick("use", "使用"), OverlayTableColumnFlags.WidthFixed, 62 * s);
        ui.TableSetupColumn(ClientLocale.Pick("mod", "词缀"), OverlayTableColumnFlags.WidthStretch, 1f);
        ui.TableSetupColumn(ClientLocale.Pick("min", "最小"), OverlayTableColumnFlags.WidthFixed, 64 * s);
        for (int i = 0; i < card.Filters.Count; i++)
        {
            var f = card.Filters[i];
            ui.PushId(i);
            ui.TableNextRow();
            ui.TableNextColumn();
            changed |= ui.Checkbox("##use", ref f.Selected);
            ui.SameLine();
            ui.TextColored(f.Useful ? Gold : Dim, f.Tag);
            ui.TableNextColumn();
            ui.TextWrapped(f.Text, f.Kind == "crafted" ? Rgb(0xB4B4FF) : f.Kind == "fractured" ? Rgb(0xA29162) : f.Section == "explicit" ? Blue : Grey);
            ui.TableNextColumn();
            if (f.HasMin)
            {
                ui.SetNextItemWidth(-1f);
                if (ui.InputFloat("##min", ref f.Min, format: f.Whole ? "%.0f" : "%.1f")) f.Selected = changed = true;
            }
            ui.PopId();
        }
        ui.EndTable();
        if (changed && card.CanSearch) _refilterAt = Environment.TickCount64 + RefilterDelayMs;
    }

    static void Listings(IOverlayDraw ui, CardListings listings)
    {
        ui.Separator();
        if (listings.Rows.Count == 0) { ui.TextWrapped(ClientLocale.Pick("No comparable offers. Untick filters or lower minimums.", "没有可比较的报价。请取消勾选筛选项或降低最低值。"), Dim); return; }
        float s = ui.Scale;
        ui.BeginTable("listings", 4, OverlayTableFlags.None);
        ui.TableSetupColumn(ClientLocale.Pick("price", "价格"), OverlayTableColumnFlags.WidthFixed, 72 * s);
        ui.TableSetupColumn(ClientLocale.Pick("item", "物品"), OverlayTableColumnFlags.WidthStretch, 1f);
        ui.TableSetupColumn(ClientLocale.Pick("seller", "卖家"), OverlayTableColumnFlags.WidthFixed, 120 * s);
        ui.TableSetupColumn(ClientLocale.Pick("age", "时长"), OverlayTableColumnFlags.WidthFixed, 34 * s);
        foreach (var row in listings.Rows)
        {
            ui.TableNextRow();
            ui.TableNextColumn();
            ui.Text(row.Price);
            ui.TableNextColumn();
            ui.TextColored(White, row.Name);
            ui.TableNextColumn();
            ui.TextColored(row.Status switch { "afk" => Orange, "offline" => Dim, _ => Green }, row.Seller);
            ui.TableNextColumn();
            ui.TextDisabled(row.Age);
        }
        ui.EndTable();
    }

    // ---- Ctrl+C to the game ----

    /// <summary>Ctrl+C sent via LECE 1.9.0 synthetic input (immune to Ctrl-release races and UIPI), falling back to
    /// Win32 SendInput when the overlay reports synthetic input unavailable. Never Alt: the game copies mod names and
    /// tiers without it, and Alt is also its Pin Popups key.</summary>
    void SendCopyToGame(bool ctrlHeld)
    {
        const ushort ctrl = 0x11, c = 0x43;
        try
        {
            if (_overlay.SendSyntheticInput(OverlaySyntheticInputKind.KeyDown, ctrl))
            {
                bool pressed = _overlay.SendSyntheticInput(OverlaySyntheticInputKind.KeyPress, c);
                _overlay.SendSyntheticInput(OverlaySyntheticInputKind.KeyUp, ctrl);
                if (pressed) return;
            }
        }
        catch (Exception e) when (e is NotSupportedException or InvalidOperationException) { }

        bool ctrlStillDown = ctrlHeld && (GetAsyncKeyState(ctrl) & 0x8000) != 0;
        (ushort Key, bool Up)[] keys = ctrlStillDown ? [(c, false), (c, true)] : [(ctrl, false), (c, false), (c, true), (ctrl, true)];
        var input = new Input[keys.Length];
        for (int i = 0; i < keys.Length; i++)
            input[i] = new Input { Type = 1, Key = keys[i].Key, Scan = (ushort)MapVirtualKeyW(keys[i].Key, 0), Flags = keys[i].Up ? 2u : 0u };
        uint sent = SendInput((uint)input.Length, input, Marshal.SizeOf<Input>());
        if (sent == 0)
            _context.Logger.Warn($"price check: SendInput failed (err {Marshal.GetLastWin32Error()})");
    }

    /// <summary>Win32 INPUT with its KEYBDINPUT member (x64: 40 bytes, the union is as big as MOUSEINPUT).</summary>
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    struct Input
    {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(8)] public ushort Key;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint Flags;
    }

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint mapType);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
}
