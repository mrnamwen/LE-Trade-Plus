using GameServer.Modding;

namespace LeTrade.Bridge;

/// <summary>
/// Faustus's Currency Exchange at the 3.29 economy: LE.trade's server builds the rates for its League Clock's day (poe.ninja's
/// Allflame exchange history, each item rolled within ±10% per league, with a launch premium) and this
/// publishes them to LocalExile's exchange, as the liveeconomy mod does with live prices. Turn liveeconomy off with it: both
/// write the same rates file. The server answers locally; nothing here goes to the internet.
/// </summary>
sealed class FaustusExchange : IDisposable
{
    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(20) };

    // LocalExile deducts earlier Divine trades from every Divine pair. Even VolumeShare=0
    // budgets a million *items* per level, easily exhausted for shards. Budget a million
    // Chaos on the first level instead, enough for a late-league Mirror. faustus.ts supplies
    // at least 1 Chaos/hour, and the smallest level takes 10% with a minimum 70% roll.
    // Scaling the share leaves historical volumes intact for spreads and patient orders.
    const double VolumeShare = 1_000_000 / (0.10 * 0.70);

    // At 357.5 Chaos per Divine, ExchangeRatio.Below rounds 180 / (0.99 / 357.5)
    // up to 65,001 and rejects the order. Leave a tiny margin at the 65,000 boundary.
    internal static ExchangeOptions Options => new(VolumeShare: VolumeShare, SpreadScale: 1 - 1e-10);

    /// <summary>Refresh market prices and advance the exchange clock.</summary>
    static readonly TimeSpan Every = TimeSpan.FromMinutes(5), AfterFailure = TimeSpan.FromSeconds(30);

    readonly IModContext _mod;
    readonly Func<int> _port;
    readonly CancellationTokenSource _stop = new();
    string? _last;

    public FaustusExchange(IModContext mod, Func<int> port)
    {
        _mod = mod;
        _port = port;
        ExchangeRateStore.Use(mod.Manifest.Id, Options);
        var token = _stop.Token;
        _ = Task.Run(() => KeepUpdated(token), token);
    }

    async Task KeepUpdated(CancellationToken stop)
    {
        bool told = false;
        try
        {
            while (!stop.IsCancellationRequested)
            {
                TimeSpan wait = Every;
                try
                {
                    string json = await Http.GetStringAsync($"http://127.0.0.1:{_port()}/api/le/exchange-rates", stop);
                    if (json != _last)
                    {
                        ExchangeRateStore.Publish(json);
                        _last = json;
                        if (!told) { _mod.Log("Faustus's exchange trades at LE.trade's 3.29 economy"); told = true; }
                    }
                }
                catch (Exception e) when (!stop.IsCancellationRequested && e is HttpRequestException or IOException or UnauthorizedAccessException
                    or FormatException or TaskCanceledException)
                {
                    // The LE.trade server is still starting (or off): the exchange keeps the last rates.
                    if (told) _mod.Log($"exchange rates: {e.Message} (the last ones stay)");
                    wait = AfterFailure;
                }
                await Task.Delay(wait, stop);
            }
        }
        catch (Exception e) when (stop.IsCancellationRequested && e is OperationCanceledException or ObjectDisposedException) { }
    }

    public void Dispose()
    {
        _stop.Cancel();
        _stop.Dispose();
    }
}
