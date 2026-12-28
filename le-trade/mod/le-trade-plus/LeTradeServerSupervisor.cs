using System.Diagnostics;
using System.Net.Http;

namespace LeTrade.Bridge;

/// <summary>
/// Runtime supervisor for the bundled LE.trade Node server.  The upstream launcher
/// only checks that a PID exists.  A process restoring a very large persisted market
/// can stay alive, bound to no port, for tens of minutes.  This supervisor owns
/// readiness: it starts the server when the recorded one is gone, waits without a
/// startup deadline until the loopback HTTP endpoint answers (the Node process makes
/// forward progress while restoring its SQLite state), and only replaces a process
/// that has already answered and then stopped answering for a sustained period.
/// Never kill a first startup for being slow: that would discard its restore progress
/// and force a fresh-stock rebuild, which can take longer than the original startup.
/// </summary>
sealed partial class LeTradeServer
{
    static readonly HttpClient ProbeClient = new() { Timeout = TimeSpan.FromMilliseconds(750) };
    readonly Lock SupervisionGate = new();
    DateTime _lastSupervisionUtc = DateTime.MinValue;
    DateTime _lastWaitingLogUtc = DateTime.MinValue;
    DateTime _lastLaunchUtc = DateTime.MinValue;
    DateTime _nextLaunchUtc = DateTime.MinValue;
    DateTime _unhealthySinceUtc = DateTime.MinValue;
    volatile bool _wasHealthy;
    bool _runReachedReady;
    int _launchFailures;
    int _consecutiveProbeFailures;

    enum ProbeStatus { NotReady, OwnReady, ForeignServer }

    /// <summary>Whether the bundled server answered the supervisor's last HTTP probe. With autostart off the
    /// bridge still attempts a manually run server; a refused connection is retried by the purchase tick.</summary>
    public bool IsReady => !_choices.Autostart || _wasHealthy;

    // A ready server may be busy flushing the background stock on a slow disk. Startup (never ready)
    // is never timed out; only a post-ready outage longer than this grace is restarted.
    const int HealthyOutageGraceSeconds = 300;
    const int RapidExitSeconds = 15;

    /// <summary>Called by the bridge's existing 250 ms scan; work is throttled to one probe per second.</summary>
    public void Supervise()
    {
        lock (SupervisionGate)
        {
            if (!_choices.Autostart) return;
            DateTime now = DateTime.UtcNow;
            if (now - _lastSupervisionUtc < TimeSpan.FromSeconds(1)) return;
            _lastSupervisionUtc = now;
            if (!File.Exists(_bundle))
            {
                if ((now - _lastWaitingLogUtc).TotalSeconds >= 60)
                {
                    _lastWaitingLogUtc = now;
                    _mod.Log($"no LE.trade server in {Path.GetDirectoryName(_bundle)}: rebuild the mod with its server bundle");
                }
                return;
            }

            string hash = Hash(_bundle);
            ServerState? running = Recorded();
            if (running is not null && !Matches(running, hash))
            {
                StopRecorded("a new build or new settings");
                running = null;
            }
            if (running is not null && !Alive(running.Pid, running.Started))
            {
                double uptime = _lastLaunchUtc == DateTime.MinValue ? double.MaxValue : (now - _lastLaunchUtc).TotalSeconds;
                bool rapid = !_runReachedReady || uptime < RapidExitSeconds;
                _wasHealthy = false;
                _runReachedReady = false;
                _unhealthySinceUtc = DateTime.MinValue;
                _consecutiveProbeFailures = 0;
                StopRecorded("process exited");
                if (rapid)
                {
                    _launchFailures++;
                    int delay = Math.Min(60, 1 << Math.Min(_launchFailures, 6));
                    _nextLaunchUtc = now.AddSeconds(delay);
                    _mod.Log($"LE.trade server (pid {running.Pid}) exited before becoming ready; retry {_launchFailures} in {delay}s");
                }
                else
                {
                    _mod.Log($"LE.trade server (pid {running.Pid}) is no longer running; the supervisor will restart it");
                }
                running = null;
            }
            if (running is not null && !string.Equals(running.Language, _choices.Language, StringComparison.Ordinal))
            {
                UpdateRecordedLanguage(running);
                running = running with { Language = _choices.Language };
            }

            if (running is null)
            {
                if (now < _nextLaunchUtc) return;
                LaunchFromSupervisor(hash, now);
                return;
            }

            ProbeStatus status = Probe(running.Pid);
            if (status == ProbeStatus.OwnReady)
            {
                _consecutiveProbeFailures = 0;
                if (!_wasHealthy)
                {
                    _wasHealthy = true;
                    _runReachedReady = true;
                    _launchFailures = 0;
                    _unhealthySinceUtc = DateTime.MinValue;
                    _mod.Log($"LE.trade server ready (pid {running.Pid}) at {LocalUrl}; HTTP market data is being served");
                }
                return;
            }

            if (status == ProbeStatus.ForeignServer)
            {
                _wasHealthy = false;
                if ((now - _lastWaitingLogUtc).TotalSeconds >= 15)
                {
                    _lastWaitingLogUtc = now;
                    _mod.Log($"port {_choices.Port} is held by another server (not pid {running.Pid} / {BridgePaths.ModId}); stop it or change the LE.trade Plus port in settings");
                }
                return;
            }

            // Ignore short pauses while Node fills the market in the background,
            // GC runs or the game loads a map.  Only a sustained outage changes state or logs.
            _consecutiveProbeFailures++;
            if (_consecutiveProbeFailures < 15) return;
            if (_wasHealthy)
            {
                _wasHealthy = false;
                _mod.Log($"LE.trade server (pid {running.Pid}) stopped answering market-data probes; supervising recovery");
            }

            // A single missed probe is not a failed startup (GC pause, host reload).
            // Measure the grace period from the first consecutive failed probe.
            if (_unhealthySinceUtc == DateTime.MinValue) _unhealthySinceUtc = now;
            double age = (now - _unhealthySinceUtc).TotalSeconds;

            // This process has not answered yet. Restoring the saved stock or rebuilding a fresh one is
            // synchronous disk work that can exceed any fixed startup deadline; killing it loses the
            // progress and sends the supervisor into a slower retry loop. Upstream (0.4.11) never kills
            // an initial startup; keep waiting for HTTP and let the pending market requests complete.
            if (!_runReachedReady)
            {
                if ((now - _lastWaitingLogUtc).TotalSeconds >= 30)
                {
                    _lastWaitingLogUtc = now;
                    _mod.Log($"LE.trade server (pid {running.Pid}) is still starting ({age:0}s without a successful probe); waiting for HTTP, market requests stay pending");
                }
                return;
            }

            if (age < HealthyOutageGraceSeconds)
            {
                if ((now - _lastWaitingLogUtc).TotalSeconds >= 30)
                {
                    _lastWaitingLogUtc = now;
                    _mod.Log($"LE.trade server (pid {running.Pid}) is recovering its HTTP response ({age:0}s elapsed); market requests stay pending");
                }
                return;
            }

            _mod.Log($"LE.trade server (pid {running.Pid}) stopped answering for {age:0}s after becoming ready; restarting it with its saved stock");
            StopRecorded("market-data response timeout");
            _wasHealthy = false;
            _runReachedReady = false;
            _unhealthySinceUtc = DateTime.MinValue;
            _nextLaunchUtc = now.AddSeconds(2);
        }
    }

    void LaunchFromSupervisor(string hash, DateTime now)
    {
        _wasHealthy = false;
        _runReachedReady = false;
        _unhealthySinceUtc = DateTime.MinValue;
        _consecutiveProbeFailures = 0;
        _lastLaunchUtc = now;
        try { Start(hash); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException
            or System.ComponentModel.Win32Exception or NotSupportedException)
        {
            _mod.Log($"LE.trade supervisor could not start the server: {e.Message}");
        }
        ServerState? launched = Recorded();
        if (launched is not null && Alive(launched.Pid, launched.Started))
        {
            _nextLaunchUtc = DateTime.MinValue;
            _lastWaitingLogUtc = DateTime.MinValue;
            _mod.Log($"LE.trade supervisor launched pid {launched.Pid}");
            return;
        }
        _launchFailures++;
        int delay = Math.Min(60, 1 << Math.Min(_launchFailures, 6));
        _nextLaunchUtc = now.AddSeconds(delay);
        _mod.Log($"LE.trade supervisor launch did not produce a live process; retry {_launchFailures} in {delay}s");
    }

    ProbeStatus Probe(int expectedPid)
    {
        try
        {
            using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(750));
            string healthUrl = $"http://127.0.0.1:{_choices.Port}/api/le/health";
            using var response = ProbeClient.GetAsync(healthUrl, HttpCompletionOption.ResponseContentRead, cancellation.Token)
                .GetAwaiter().GetResult();
            if (response.IsSuccessStatusCode)
            {
                string body = response.Content.ReadAsStringAsync(cancellation.Token).GetAwaiter().GetResult();
                var json = System.Text.Json.Nodes.JsonNode.Parse(body);
                bool ok = (bool?)json?["ok"] == true;
                int pid = (int?)json?["pid"] ?? 0;
                string modId = (string?)json?["modId"] ?? "";
                if (ok && pid == expectedPid && string.Equals(modId, BridgePaths.ModId, StringComparison.Ordinal))
                    return ProbeStatus.OwnReady;
                return ProbeStatus.ForeignServer;
            }
            // An older le-trade-bridge server returns 404 on /api/le/health while answering /api/trade/data/leagues.
            if (response.StatusCode == System.Net.HttpStatusCode.NotFound)
            {
                string legacyUrl = $"http://127.0.0.1:{_choices.Port}/api/trade/data/leagues";
                using var legacy = ProbeClient.GetAsync(legacyUrl, HttpCompletionOption.ResponseHeadersRead, cancellation.Token)
                    .GetAwaiter().GetResult();
                if (legacy.IsSuccessStatusCode) return ProbeStatus.ForeignServer;
            }
            return ProbeStatus.NotReady;
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or OperationCanceledException or InvalidOperationException or System.Text.Json.JsonException)
        {
            return ProbeStatus.NotReady;
        }
    }
}
