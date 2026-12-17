using Microsoft.Extensions.Logging;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// Predictive face-off (thesis review 2026-12-10: "detect the other robot from afar and avoid it before the deadlock").
/// <para>
/// The deadlock breaker used to act only once a pair had stopped: nose to nose (both still 2 s, under 0.8 m) or after
/// 6 s behind a robot that stays put. By then Nav2's collision monitor (the LiDAR) had already stopped both robots a few
/// centimetres apart, where nothing can turn and a step back is the only way out, and sometimes the NAVIGATE had already
/// failed NAVIGATION_BLOCKED (lab 2026-12-08 J081226001/002: both granted, face to face 0.54 m apart at EP-QUEUE-A, 100 s;
/// lab 2026-12-14 J141226001: blocked 0.33 m short of EP-CHARGE).
/// </para>
/// <para>
/// The Host sees what one robot's LiDAR cannot: where the other robot is and the path it is about to drive, also round a
/// corner. Each breaker tick (0.5 s) it looks at every pair of robots with work: when each one's path ahead (up to
/// <see cref="TrafficOptions.FaceOffLookAheadMeters"/>) runs through the other one's body and they are closing in, they
/// will meet head on. The breaker then parts them right away, while they are still more than a body length apart and
/// one of them can still back off to a free place: the same choice of who gives way, and the same retreat, as for a pair
/// that already stands still. Robots crossing, or one following the other, never match: the one behind is not on the
/// path ahead of the one in front, and a robot crossing is off the other's path by the time it gets there.
/// </para>
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>Two robot bodies (about 0.32 x 0.26 m each) whose centre lines pass closer than this cannot pass each other.</summary>
    public const double FaceOffBodyClearanceMeters = 0.40;

    /// <summary>Closer than this (centre to centre) the stand-still checks and the step back take over.</summary>
    public const double FaceOffMinGapMeters = 0.55;

    /// <summary>The gap must have shrunk by at least this since the last look (two robots closing in).</summary>
    public const double FaceOffClosingMeters = 0.02;

    /// <summary>Last centre-to-centre gap of each pair, to see whether they are closing in.</summary>
    private static readonly Dictionary<(Guid, Guid), (double Gap, DateTimeOffset At)> FaceOffGaps = [];

    /// <summary>
    /// The first <paramref name="meters"/> of a path from the point nearest (x, y) on, starting at (x, y). The robot is
    /// placed on the nearest segment (not the nearest vertex: on a sparse path that vertex can lie behind it, and the
    /// look-ahead would first run backwards).
    /// </summary>
    public static IReadOnlyList<(double X, double Y)> PathAheadWithin(
        IReadOnlyList<(double X, double Y)> path, double x, double y, double meters)
    {
        IReadOnlyList<(double X, double Y)> ahead;
        if (path.Count < 2)
        {
            ahead = path;
        }
        else
        {
            var segment = 1;
            var best = double.PositiveInfinity;
            for (var i = 1; i < path.Count; i++)
            {
                var d = SegmentDistance(x, y, path[i - 1].X, path[i - 1].Y, path[i].X, path[i].Y);
                if (d < best - 1e-9)
                {
                    best = d;
                    segment = i;
                }
            }

            ahead = path.Skip(segment).ToList();
        }

        var result = new List<(double X, double Y)> { (x, y) };
        var length = 0.0;
        foreach (var p in ahead)
        {
            var last = result[^1];
            var step = Math.Sqrt(Math.Pow(p.X - last.X, 2) + Math.Pow(p.Y - last.Y, 2));
            if (length + step > meters)
            {
                var t = step <= 1e-9 ? 0 : (meters - length) / step;
                result.Add((last.X + t * (p.X - last.X), last.Y + t * (p.Y - last.Y)));
                break;
            }

            length += step;
            result.Add(p);
        }

        return result;
    }

    /// <summary>Shortest distance from (x, y) to the polyline.</summary>
    public static double DistanceToPolyline(IReadOnlyList<(double X, double Y)> line, double x, double y)
    {
        if (line.Count == 0)
        {
            return double.PositiveInfinity;
        }

        if (line.Count == 1)
        {
            return Math.Sqrt(Math.Pow(line[0].X - x, 2) + Math.Pow(line[0].Y - y, 2));
        }

        var best = double.PositiveInfinity;
        for (var i = 1; i < line.Count; i++)
        {
            best = Math.Min(best, SegmentDistance(x, y, line[i - 1].X, line[i - 1].Y, line[i].X, line[i].Y));
        }

        return best;
    }

    /// <summary>
    /// The two robots will meet head on: each one's path ahead (its first <paramref name="lookAhead"/> metres) passes
    /// within <see cref="FaceOffBodyClearanceMeters"/> of the other one's centre, they stand between
    /// <see cref="FaceOffMinGapMeters"/> and <paramref name="lookAhead"/> apart and the gap is shrinking.
    /// </summary>
    public static bool HeadOnAhead(
        (double X, double Y) a, IReadOnlyList<(double X, double Y)> pathOfA,
        (double X, double Y) b, IReadOnlyList<(double X, double Y)> pathOfB,
        double lookAhead, double? previousGap)
    {
        var gap = Math.Sqrt(Math.Pow(a.X - b.X, 2) + Math.Pow(a.Y - b.Y, 2));
        if (gap < FaceOffMinGapMeters || gap > lookAhead || pathOfA.Count == 0 || pathOfB.Count == 0)
        {
            return false;
        }

        if (previousGap is { } before && before - gap < FaceOffClosingMeters)
        {
            return false; // not closing in (or one of them waits): nothing to foresee
        }

        var aheadOfA = PathAheadWithin(pathOfA, a.X, a.Y, lookAhead);
        var aheadOfB = PathAheadWithin(pathOfB, b.X, b.Y, lookAhead);
        return DistanceToPolyline(aheadOfA, b.X, b.Y) <= FaceOffBodyClearanceMeters
               && DistanceToPolyline(aheadOfB, a.X, a.Y) <= FaceOffBodyClearanceMeters;
    }

    /// <summary>
    /// Pairs of robots with work (both granted, both with a MOVE out, neither backing off) about to meet head on (robot →
    /// the robot it will meet). Only in the "Zones" model and with <see cref="TrafficOptions.PredictiveFaceOff"/>.
    /// </summary>
    private async Task<Dictionary<Guid, Guid>> FaceOffsAheadAsync(TrafficSnapshot snapshot, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var found = new Dictionary<Guid, Guid>();
        var options = trafficOptions?.Value;
        if (options is null || !options.ZonesOnlyRequested || !options.PredictiveFaceOff)
        {
            return found;
        }

        var lookAhead = Math.Max(FaceOffMinGapMeters + 0.1, options.FaceOffLookAheadMeters);
        var moving = snapshot.Robots
            .Where(r => r.X is double && r.Y is double && r.Phase == TrafficRobotPhase.Authorized
                        && r.WaitingReason == TrafficWaitingReason.None && !r.ProposedPath.IsDefaultOrEmpty)
            .ToList();
        var seen = new HashSet<(Guid, Guid)>();
        for (var i = 0; i < moving.Count; i++)
        {
            for (var j = i + 1; j < moving.Count; j++)
            {
                var (a, b) = (moving[i], moving[j]);
                var pair = a.RobotId.CompareTo(b.RobotId) < 0 ? (a.RobotId, b.RobotId) : (b.RobotId, a.RobotId);
                seen.Add(pair);
                var gap = Math.Sqrt(Math.Pow(a.X!.Value - b.X!.Value, 2) + Math.Pow(a.Y!.Value - b.Y!.Value, 2));
                double? previous;
                lock (DeadlockSince)
                {
                    previous = FaceOffGaps.TryGetValue(pair, out var g) && (now - g.At).TotalSeconds <= 3 ? g.Gap : null;
                    FaceOffGaps[pair] = (gap, now);
                }

                if (previous is null)
                {
                    continue; // first look at this pair: no way to tell yet whether they are closing in
                }

                var pathOfA = a.ProposedPath.Select(p => (p.X, p.Y)).ToList();
                var pathOfB = b.ProposedPath.Select(p => (p.X, p.Y)).ToList();
                if (!HeadOnAhead((a.X!.Value, a.Y!.Value), pathOfA, (b.X!.Value, b.Y!.Value), pathOfB, lookAhead, previous))
                {
                    continue;
                }

                // Both must be robots with work driving a MOVE (an idle robot is moved by RobotCare / the idle checks).
                if (await OpenMoveAsync(a.RobotId, cancellationToken) is not { Retreating: false }
                    || await OpenMoveAsync(b.RobotId, cancellationToken) is not { Retreating: false })
                {
                    continue;
                }

                found[a.RobotId] = b.RobotId;
                logger.LogWarning(
                    "Deadlock ahead: robots {A} and {B} drive head on ({Gap:F2} m apart, closing in): parted before they meet",
                    a.RobotId, b.RobotId, gap);
                await RecordTrafficDecisionAsync(a.RobotId, "face-off-ahead",
                    FormattableString.Invariant($"other={b.RobotId}:gap={gap:F2}"), cancellationToken);
            }
        }

        lock (DeadlockSince)
        {
            foreach (var gone in FaceOffGaps.Keys.Where(k => !seen.Contains(k)).ToList())
            {
                FaceOffGaps.Remove(gone);
            }
        }

        return found;
    }
}
