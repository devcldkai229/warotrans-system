using System.Collections.Concurrent;
using Microsoft.Extensions.Options;

namespace WaroTrans.Evidence.Recorder.Features.Live;

/// <summary>Cloud Live Camera relay limits (section <c>Evidence:Live</c>, design §10).</summary>
public sealed class LiveCameraOptions
{
    public const string SectionName = "Evidence:Live";

    /// <summary>A viewer's lease; the web renews it while the panel is open.</summary>
    public int LeaseSeconds { get; set; } = 15;

    /// <summary>A frame older than this is never shown as live.</summary>
    public int FrameTtlSeconds { get; set; } = 3;

    public double MaxFps { get; set; } = 3;

    public int MaxFrameBytes { get; set; } = 200 * 1024;

    /// <summary>How often a robot asks whether anyone is watching (it backs off itself when nobody is).</summary>
    public int DemandPollSeconds { get; set; } = 2;
}

public sealed record LiveFrame(byte[] Jpeg, long Sequence, DateTimeOffset CapturedAtUtc, DateTimeOffset ReceivedAtUtc);

/// <summary>
/// One latest JPEG per robot, in memory only (no disk, no S3, no queue), and the viewer leases that make a robot send
/// frames at all. A Recorder restart drops both: robots see no demand and stop, the web asks for a new lease.
/// </summary>
public sealed class LiveFrameRegistry(IOptions<LiveCameraOptions> options, TimeProvider clock)
{
    private readonly ConcurrentDictionary<string, DateTimeOffset> _leases = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, LiveFrame> _frames = new(StringComparer.OrdinalIgnoreCase);
    private long _sequence;

    public LiveCameraOptions Options => options.Value;

    public DateTimeOffset Lease(string robotCode)
    {
        var until = clock.GetUtcNow().AddSeconds(Math.Clamp(options.Value.LeaseSeconds, 5, 60));
        _leases[robotCode] = until;
        return until;
    }

    public bool IsWanted(string robotCode) =>
        _leases.TryGetValue(robotCode, out var until) && until > clock.GetUtcNow();

    public enum AcceptResult { Accepted, NoViewer, TooFast }

    public AcceptResult Accept(string robotCode, byte[] jpeg, DateTimeOffset? capturedAtUtc)
    {
        if (!IsWanted(robotCode))
        {
            _frames.TryRemove(robotCode, out _);
            return AcceptResult.NoViewer;
        }

        var now = clock.GetUtcNow();
        var minGap = TimeSpan.FromSeconds(0.8 / Math.Clamp(options.Value.MaxFps, 0.2, 10));
        if (_frames.TryGetValue(robotCode, out var last) && now - last.ReceivedAtUtc < minGap)
        {
            return AcceptResult.TooFast;
        }

        // The robot's capture time is kept only when plausible (clock drift must not make a stale frame look live).
        var captured = capturedAtUtc is { } c && c <= now.AddSeconds(2) && c >= now.AddSeconds(-30) ? c : now;
        _frames[robotCode] = new LiveFrame(jpeg, Interlocked.Increment(ref _sequence), captured, now);
        return AcceptResult.Accepted;
    }

    /// <summary>The latest frame if it is fresh (within the TTL), otherwise null.</summary>
    public LiveFrame? Latest(string robotCode)
    {
        if (!_frames.TryGetValue(robotCode, out var frame))
        {
            return null;
        }

        var ttl = TimeSpan.FromSeconds(Math.Clamp(options.Value.FrameTtlSeconds, 1, 30));
        return clock.GetUtcNow() - frame.CapturedAtUtc <= ttl ? frame : null;
    }
}
