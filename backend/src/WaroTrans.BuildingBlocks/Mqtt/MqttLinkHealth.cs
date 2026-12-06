using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Options;

namespace WaroTrans.BuildingBlocks.Mqtt;

/// <summary>
/// The Host's own link to the broker, as its uplink subscriber sees it. Robot silence means "the robot is off the network"
/// only while this link is known to work: when the Host itself loses the broker (AWS IoT Core, the Host's network), every
/// robot falls silent at once although none of them is gone. Judging them then marked every robot OFFLINE, aborted their
/// NAVIGATEs, and after the offline grace opened a payload recovery for every robot with cargo and put it in maintenance.
/// <para>
/// Proof the link works: any message from the broker, or the answer to a ping the subscriber sends when nothing arrived
/// for a second. A lost connection or an unanswered ping ends the "up" period; the next proof starts a new one.
/// </para>
/// Nothing tracks it (no subscriber runs: tests, tools): <see cref="Steady"/> stays true, as before.
/// </summary>
public sealed class MqttLinkHealth(IOptions<MqttOptions> options)
{
    /// <summary>Proof older than this does not count: the subscriber proves the link at least every second.</summary>
    public static readonly TimeSpan ProofMaxAge = TimeSpan.FromSeconds(3);

    private readonly object _gate = new();
    private bool _tracked;
    private DateTimeOffset? _upSince;
    private DateTimeOffset _lastProof = DateTimeOffset.MinValue;

    /// <summary>
    /// How long the link must have been up before robot silence is judged again: as long as after a Host start (three
    /// heartbeat timeouts), so every robot has had time to be heard and the backlog the broker kept is worked off.
    /// </summary>
    public TimeSpan SettleTime => TimeSpan.FromSeconds(3 * Math.Max(1, options.Value.HeartbeatTimeoutSeconds));

    /// <summary>The subscriber runs: from now on silence is judged against this link.</summary>
    public void Track()
    {
        if (!options.Value.SilenceNeedsLink)
        {
            return;
        }

        lock (_gate)
        {
            _tracked = true;
        }
    }

    /// <summary>Something came from the broker (a message, a ping answer, a finished SUBSCRIBE).</summary>
    public void Proven(DateTimeOffset now)
    {
        lock (_gate)
        {
            _upSince ??= now;
            if (now > _lastProof)
            {
                _lastProof = now;
            }
        }
    }

    /// <summary>The connection dropped or a ping went unanswered.</summary>
    /// <returns>True when the link was up until now (the first report of this loss).</returns>
    public bool Lost()
    {
        lock (_gate)
        {
            var wasUp = _upSince is not null;
            _upSince = null;
            return wasUp;
        }
    }

    public bool IsTracked
    {
        get
        {
            lock (_gate)
            {
                return _tracked;
            }
        }
    }

    /// <summary>Start of the current up period; null while the link is down.</summary>
    public DateTimeOffset? UpSince
    {
        get
        {
            lock (_gate)
            {
                return _upSince;
            }
        }
    }

    /// <summary>
    /// True when robot silence may be judged: the link has been up without a break for <see cref="SettleTime"/> and was
    /// proven within <see cref="ProofMaxAge"/>. Always true when nothing tracks the link.
    /// </summary>
    public bool Steady(DateTimeOffset now)
    {
        lock (_gate)
        {
            if (!_tracked)
            {
                return true;
            }

            return _upSince is { } up && now - up >= SettleTime && now - _lastProof <= ProofMaxAge;
        }
    }

    /// <summary>
    /// When a robot was last heard for the purpose of "silent for how long": its own last message, but never earlier than
    /// the start of the current up period. While the Host could not hear anybody, nobody can be said to have been silent.
    /// </summary>
    public DateTimeOffset? SilentSince(DateTimeOffset? lastHeard)
    {
        var up = UpSince;
        if (!IsTracked || up is null)
        {
            return lastHeard;
        }

        return lastHeard is { } heard && heard > up ? heard : up;
    }
}
