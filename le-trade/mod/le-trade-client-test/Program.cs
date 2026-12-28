using System.Net;
using System.Text;
using System.Text.Json;
using LeTrade.Client;
using LocalExile.Client.Host;
using LocalExile.Client.Host.Native;
using LocalExile.Client.Sdk;
using LocalExile.Client.Sdk.Engine;

const string Item = "Item Class: Boots\nRarity: Rare\nDread Spark\nTwo-Toned Boots\n--------\nQuality: +20% (augmented)\nEvasion Rating: 174 (augmented)\nEnergy Shield: 36 (augmented)\n--------\nRequirements:\nLevel: 70\nDex: 62\nInt: 62\n--------\nSockets: B-G-B-R\n--------\nItem Level: 86\n--------\n+11% to Cold and Lightning Resistances (implicit)\n--------\n+82 to maximum Life\n30% increased Movement Speed\n+42% to Fire Resistance\n+40% to Cold Resistance\n--------\nCorrupted";
const string Answer = """
{"kind":"item","title":"Dread Spark","fairValueChaos":412.4,"rates":{"divine":200,"mirror":90000},"leagueDay":3.25,"approximate":true,"item":{"frameType":2},
 "filters":[{"id":"explicit.stat_1","text":"+82 to maximum Life","value":82,"min":73,"section":"explicit","tier":4,"tierCount":9,"kind":"prefix","useful":true,"selected":true},
  {"id":"explicit.stat_2","text":"1.2% of Damage Leeched","value":1.5,"min":1.2,"section":"explicit","useful":false,"selected":true},
  {"id":"pseudo.x","text":"+60% total Resistance","value":60,"min":54,"section":"pseudo","useful":false,"selected":false}],
 "query":{"query":{"status":{"option":"any"},"stats":[{"type":"and","filters":[]}],"type":"Two-Toned Boots"},"sort":{"price":"asc"}},
 "listings":{"searchId":"abc","total":12,"rows":[{"id":"1","name":"Foe Pace","baseType":"Two-Toned Boots","price":{"amount":2,"currency":"divine"},"priceChaos":400,"fairValueChaos":410,"seller":"Seller#1","status":"afk","indexedAt":1}]},
 "breakdown":{"archetype":"life boots","strong":2,"strongT1":1,"dead":1,"path":"Essence of Greed","formula":["base 5 c"]},
 "history":{"label":"rare boots","points":[{"t":0,"n":1,"avg":100,"min":1,"max":1},{"t":172800000,"n":1,"avg":150,"min":1,"max":1}]},
 "warnings":[],"unmatched":["odd line"],"relaxed":["life 73 to 60"]}
""";
static void Assert(bool ok, string what) { if (!ok) throw new InvalidOperationException("failed: " + what); Console.WriteLine("ok  " + what); }

// The data: money, filters, and the edited search (ticked filters only, decimals as typed) in English and Chinese modes.
ClientLocale.SetForTests(false);
var card = PriceCheckCard.Parse(JsonDocument.Parse(Answer).RootElement);
Assert(card.Money(412.4) == "2.1 div" && card.Money(9.44) == "9.4 c" && card.Money(0.0184) == "0.018 c" && card.Money(180000) == "2.0 mirror" && card.Money(null) == "-", "money (en)");
Assert(card.Filters.Select(f => f.Tag).SequenceEqual(["T4", "", "sum"]) && card.Filters[0].Whole && !card.Filters[1].Whole, "filters (en)");
Assert(card.Trend is { Change: 50, Days: 2 } && card.Listings!.Rows[0] is { Price: "2 div", Name: "Foe Pace" }, "trend and offers (en)");
using (var edited = JsonDocument.Parse(card.EditedSearch()))
{
    var search = edited.RootElement.GetProperty("query");
    Assert(search.GetProperty("sort").GetProperty("price").GetString() == "asc" && search.GetProperty("query").GetProperty("type").GetString() == "Two-Toned Boots", "the edited search keeps the rest");
    Assert(search.GetProperty("query").GetProperty("stats").GetRawText() == """[{"type":"and","filters":[{"id":"explicit.stat_1","value":{"min":73}},{"id":"explicit.stat_2","value":{"min":1.2}}]}]""", "the edited search's filters");
}

ClientLocale.SetForTests(true);
var cardZh = PriceCheckCard.Parse(JsonDocument.Parse(Answer).RootElement);
Assert(cardZh.Money(412.4) == "2.1 神圣" && cardZh.Money(9.44) == "9.4 混沌" && cardZh.Money(0.0184) == "0.018 混沌" && cardZh.Money(180000) == "2.0 魔镜" && cardZh.Money(null) == "-", "money (zh)");
Assert(cardZh.Listings!.Rows[0] is { Price: "2 神圣", Name: "Foe Pace" }, "trend and offers (zh)");
ClientLocale.SetForTests(false);

// The window: Ctrl+D, the game's copy, the card, Esc.
HttpListener? canned = null;
var batchPrice = new TaskCompletionSource<bool>();
if (Environment.GetEnvironmentVariable("LE_TRADE_URL") is null)
{
    canned = new HttpListener();
    canned.Prefixes.Add("http://127.0.0.1:38417/");
    canned.Start();
    Environment.SetEnvironmentVariable("LE_TRADE_URL", "http://127.0.0.1:38417");
    _ = Task.Run(async () =>
    {
        while (true)
        {
            var http = await canned.GetContextAsync();
            string answer = Answer;
            if (http.Request.Url?.AbsolutePath == "/api/le/whoami")
            {
                http.Response.SetCookie(new Cookie("test_toolbar", "signed-in", "/"));
                answer = "{}";
            }
            if (http.Request.Url?.AbsolutePath == "/api/le/profiles/TestExile/merchant/autoprice")
            {
                using var payload = await JsonDocument.ParseAsync(http.Request.InputStream);
                batchPrice.TrySetResult(http.Request.Cookies["test_toolbar"]?.Value == "signed-in"
                    && payload.RootElement.GetProperty("mode").GetString() == "unpriced");
                answer = """{"message":"Priced"}""";
            }
            byte[] body = Encoding.UTF8.GetBytes(answer);
            http.Response.OutputStream.Write(body);
            http.Response.Close();
        }
    });
}
var game = new SimulatedNativeBridge();
using var host = new ClientHostRuntime(game);
host.Start();
game.SetSimulatedOverlayState(OverlayState.Empty with { Backend = OverlayBackend.Dx12, IsInitialized = true, DisplayWidth = 1920, DisplayHeight = 1080 });
int copies = 0;
string? copied = Item;
host.Loader.LoadInProcessMod(new ClientModManifest("le-trade-plus", "test", "1.0.0"), new TestMod(held => { copies++; Assert(held, "Ctrl is held, only C is pressed"); if (copied is not null) game.SetClipboardText(copied); }));
bool Shows(string text) => Encoding.UTF8.GetString(game.LastSubmittedOverlayFrame).Contains(text, StringComparison.Ordinal);
bool Until(string text) { for (int i = 0; i < 300; i++) { host.TickFrame(); if (Shows(text)) return true; Thread.Sleep(20); } return false; }

// Window test in English mode (default), then Chinese mode.
ClientLocale.SetForTests(false);
game.SetClipboardText("my own text");
host.TickFrame();
Assert(!Shows("LE.trade price check"), "closed at first (en)");
Assert(game.SimulateKeyEvent('D', KeyModifiers.Control, true), "Ctrl+D stays out of the game");
Assert(Until("LE.trade Fair Value") && Shows("Dread Spark") && Shows("on the market") && Shows("+82 to maximum Life") && Shows("Open on LE.trade"), "the card (en)");
Assert(game.GetClipboardText() == "my own text", "the clipboard has its text back");
Assert(game.SimulateKeyEvent(0x1B, KeyModifiers.None, true), "Esc stays out of the game");
host.TickFrame();
Assert(!Shows("LE.trade price check"), "Esc closes it (en)");
Assert(!game.SimulateKeyEvent(0x1B, KeyModifiers.None, true), "Esc goes to the game again");
game.SimulateKeyEvent('D', KeyModifiers.Control, false);
copied = null;
game.SimulateKeyEvent('D', KeyModifiers.Control | KeyModifiers.Alt, true);
Assert(Until("No item under the mouse.") && copies == 2, "no item (en)");
Assert(game.GetClipboardText() == "my own text", "the clipboard has its text back without an item too");
game.SimulateKeyEvent(0x1B, KeyModifiers.None, true);
host.TickFrame();

ClientLocale.SetForTests(true);
copied = Item;
game.SimulateKeyEvent('D', KeyModifiers.Control, false);
game.SimulateKeyEvent('D', KeyModifiers.Control, true);
Assert(Until("LE.trade 公允估值") && Shows("Dread Spark") && Shows("市场共 12 件") && Shows("在 LE.trade 上打开") && Shows("词缀") && Shows("最小"), "the card (zh) with fixed columns");
Assert(!Shows("模组") && !Shows("分钟"), "no mistranslated mod/min headers (zh)");
game.SimulateKeyEvent(0x1B, KeyModifiers.None, true);
host.TickFrame();
ClientLocale.SetForTests(false);
if (canned is not null)
{
    game.SetSimulatedPlayerIdentity(0, new PlayerIdentityInfo(1, "TestExile", 0, "Scion", 0, "", 80, 0, false, 0));
    game.SimulateKeyEvent('P', KeyModifiers.Control | KeyModifiers.Shift, true);
    host.TickFrame();
    Assert(batchPrice.Task.Wait(TimeSpan.FromSeconds(10)) && batchPrice.Task.Result, "Ctrl+Shift+P signs in before batch Autoprice");
    canned.Stop();
}

// Timeless & Cluster jewel summary parsing (EN + ZH).
const string JewelAnswer = """
{"kind":"item","title":"Lethal Pride","fairValueChaos":600,"rates":{"divine":200,"mirror":90000},"leagueDay":5,
 "item":{"frameType":3},"filters":[],"warnings":[],"unmatched":[],"relaxed":[],
 "timeless":{"conqueror":"Kaom","keystone":"Tempered by War","seedPercentile":92.5,"buyers":4,"builds":2,"bestSocket":{"label":"Duelist Right"},"highlights":[{"count":2,"name":"Double Damage"},{"count":1,"name":"Life"}]},
 "cluster":{"size":"Large","passives":8,"ilvlTier":"84+","notables":["Feed the Fury","Fuel the Fight"]}}
""";
ClientLocale.SetForTests(false);
var jewelEn = PriceCheckCard.Parse(JsonDocument.Parse(JewelAnswer).RootElement);
Assert(jewelEn.Timeless is { Conqueror: "Kaom", Keystone: "Tempered by War", Buyers: 4, Builds: 2, BestSocket: "Duelist Right" }
    && jewelEn.Timeless.Highlights.SequenceEqual(["2x Double Damage", "1x Life"]), "timeless summary (en)");
Assert(jewelEn.Cluster is { Size: "Large", Passives: 8, IlvlTier: "84+" }
    && jewelEn.Cluster.Notables.SequenceEqual(["Feed the Fury", "Fuel the Fight"]), "cluster summary (en)");

ClientLocale.SetForTests(true);
var jewelZh = PriceCheckCard.Parse(JsonDocument.Parse(JewelAnswer).RootElement);
Assert(jewelZh.Timeless is { Conqueror: "Kaom", Keystone: "Tempered by War" }
    && jewelZh.Cluster is { Size: "Large", Passives: 8 }, "timeless & cluster summary (zh)");

// LiveAlertClient.ParseEnvelope for all 5 SSE event kinds.
ClientLocale.SetForTests(false);
var liveEv = LiveAlertClient.ParseEnvelope("live_match", """{"type":"live_match","data":{"searchName":"Fast Boots","itemName":"Foe Pace","seller":"Seller#1","offerId":"off-42","price":{"amount":2,"currency":"divine"}}}""");
Assert(liveEv is { Kind: "live_match", OfferId: "off-42" } && liveEv.Title.Contains("Fast Boots") && liveEv.Message.Contains("2 div"), "SSE live_match");

var craftEv = LiveAlertClient.ParseEnvelope("craft_order", """{"type":"craft_order","data":{"message":"Craft order ready!"}}""");
Assert(craftEv is { Kind: "craft_order", OfferId: null, Message: "Craft order ready!" } && craftEv.Title.Contains("Craft Order"), "SSE craft_order");

var wantedEv = LiveAlertClient.ParseEnvelope("wanted_order", """{"type":"wanted_order","data":{"message":"Wanted order filled!"}}""");
Assert(wantedEv is { Kind: "wanted_order", OfferId: null, Message: "Wanted order filled!" } && wantedEv.Title.Contains("Wanted Order"), "SSE wanted_order");

var liqEv = LiveAlertClient.ParseEnvelope("liquidation", """{"type":"liquidation","data":{"message":"Liquidation paid out 120c."}}""");
Assert(liqEv is { Kind: "liquidation", OfferId: null, Message: "Liquidation paid out 120c." } && liqEv.Title.Contains("Liquidation"), "SSE liquidation");

var saleEv = LiveAlertClient.ParseEnvelope("merchant_sale", """{"type":"merchant_sale","data":{"itemName":"Headhunter","priceText":"90 div","buyer":"Exile99"}}""");
Assert(saleEv is { Kind: "merchant_sale", OfferId: null } && saleEv.Message.Contains("Headhunter") && saleEv.Message.Contains("90 div") && saleEv.Title.Contains("Sale"), "SSE merchant_sale");

ClientLocale.SetForTests(true);
var craftEvZh = LiveAlertClient.ParseEnvelope("craft_order", """{"type":"craft_order","data":{"message":"订单已完成"}}""");
Assert(craftEvZh is { Kind: "craft_order" } && craftEvZh.Title.Contains("制造订单"), "SSE craft_order (zh)");
ClientLocale.SetForTests(false);

Assert(PriceCheckWindow.IsItemText("Класс предмета: Ботинки\nРедкость: Редкий\n--------\nУровень предмета: 84"), "IsItemText accepts Russian headers");
Assert(PriceCheckWindow.IsItemText("物品类: 鞋子\n稀 有 度: 稀有\n--------\n物品等级: 84"), "IsItemText accepts Simplified Chinese headers");
Assert(PriceCheckWindow.IsItemText("Rarity: Rare\nDread Spark\n--------\nItem Level: 84"), "IsItemText accepts English headers");
Assert(!PriceCheckWindow.IsItemText("just random clipboard text"), "IsItemText rejects plain text");

Console.WriteLine("all passed");

sealed class TestMod(Action<bool> sendCopy) : IClientMod
{
    PriceCheckWindow? _window;
    public void Load(IClientContext context)
    {
        _window = new PriceCheckWindow(context, sendCopy);
        context.TrackDisposable(new MerchantTabBar(context));
    }
    public void Unload() => _window?.Dispose();
}
