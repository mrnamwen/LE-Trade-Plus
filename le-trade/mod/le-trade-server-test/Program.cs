// dotnet run --project le-trade/mod/le-trade-server-test -- <unpacked mod folder>
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text.Json.Nodes;
using GameServer.Modding;
using LeTrade.Bridge;

var mod = new IModContext(Path.GetFullPath(args.Single()));
var notes = new PriceNotes(Path.Combine(mod.Folder, "server"));
foreach (string note in new[] { "~price 1 autoprice", "~b/o 1 infused-engineers-orb", "~price 1 Infused Engineer's Orb" })
    if (!notes.IsAutoprice(note) || notes.Parse(note) != null) throw new Exception($"Expected pending Autoprice request: {note}");
foreach (string note in new[] { "~price 1 divine", "~price 1 engineers-orb", "~b/o 10 chaos", "~price 1 autoprice extra" })
    if (notes.IsAutoprice(note)) throw new Exception($"Unexpected Autoprice request: {note}");

Environment.SetEnvironmentVariable("LE_SEED", "1");
var previous = Environment.CurrentDirectory;
var temp = Directory.CreateTempSubdirectory("le-trade-test-");
using var listener = new TcpListener(IPAddress.Loopback, 0);
listener.Start();
int port = ((IPEndPoint)listener.LocalEndpoint).Port;
listener.Stop();
var choices = new ServerChoices(true, port, false, false, false, MaxOffers: 500);
Environment.CurrentDirectory = temp.FullName;
try
{
    using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}") };
    int Pid() => (int)JsonNode.Parse(File.ReadAllText(BridgePaths.ServerState))!["pid"]!;
    async Task WaitForMarket(LeTradeServer server, int pid)
    {
        // A probe may time out during background fill. The same process must eventually answer.
        for (int i = 0; i < 30; i++)
        {
            await Task.Delay(1050);
            server.Supervise();
            if (Pid() != pid) throw new Exception("Unchanged server was restarted");
            if (server.IsReady) return;
        }
        throw new Exception("Market never became ready");
    }

    int previousPid = 0;
    foreach (bool idols in new[] { false, true })
    {
        var server = new LeTradeServer(mod, choices, idols);
        server.Supervise();
        int pid = Pid();
        if (pid == previousPid) throw new Exception("Changing Idols did not restart the server");
        previousPid = pid;
        await WaitForMarket(server, pid);
        var reload = new LeTradeServer(mod, choices with { Language = "en" }, idols);
        await WaitForMarket(reload, pid);
        if ((string?)JsonNode.Parse(File.ReadAllText(BridgePaths.ServerState))?["language"] != "en")
            throw new Exception("Language setting was not updated");
        using var home = await http.GetAsync("/");
        home.EnsureSuccessStatusCode();
        var health = await http.GetFromJsonAsync<JsonObject>("/api/le/health");
        if ((bool?)health?["ok"] != true || (int?)health?["pid"] != pid || (string?)health?["modId"] != BridgePaths.ModId)
            throw new Exception($"Unexpected /api/le/health payload: {health}");
        var item = new
        {
            name = "Nametaker", baseName = "Graceful Sword", rarity = "unique", ilvl = 80,
            @base = "Metadata/Items/Weapons/OneHandWeapons/OneHandSwords/OneHandSword14",
            identified = true, quality = 0, stack = 1, fractured = 0, sockets = new[] { "G" },
            influences = Array.Empty<string>(),
            mods = new[]
            {
                new { id = "IncreasedAccuracySwordImplicit6", section = "implicit", values = new[] { 350 } },
                new { id = "LocalCriticalStrikeChanceUnique__20", section = "explicit", values = new[] { 34 } },
                new { id = "LifeLeechLocalPermyriadUnique__1", section = "explicit", values = new[] { 200 } },
                new { id = "ManaLeechPermyriadLocalUnique__1", section = "explicit", values = new[] { 200 } },
                new { id = "CriticalStrikeMultiplierMonsterPowerUnique__1", section = "explicit", values = new[] { 10 } },
                new { id = "LeechInstantMonsterPowerUnique__1", section = "explicit", values = new[] { 5 } },
            }
        };
        using var response = await http.PostAsJsonAsync("/api/le/game/autoprice", new { items = new[] { new { itemId = 1, item } } });
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<JsonObject>();
        Console.WriteLine(result);
        if (notes.Parse((string?)result?["notes"]?["1"]) is null) throw new Exception("Missing Nametaker price");
    }
}
finally
{
    new LeTradeServer(mod, choices with { Autostart = false }).Ensure();
    Environment.CurrentDirectory = previous;
    temp.Delete(true);
}

// Only these two members of the game host are needed to launch the real bundled server.
namespace GameServer.Modding
{
    sealed record IModContext(string Folder)
    {
        public void Log(string message) => Console.WriteLine(message);
    }
}
