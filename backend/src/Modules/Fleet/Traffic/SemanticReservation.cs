using System.Collections.Immutable;
using System.Globalization;
using System.Text.Json;

namespace WaroTrans.Fleet.Traffic;

/// <summary>Read-only Stage-3 policy loaded from semantic map adapter artifacts (DB not required).</summary>
public sealed record SemanticTrafficPolicy(
    string SemanticMapFingerprint,
    Guid MapVersionId,
    string MapVersionCode,
    double CellSizeMeters,
    double HorizonMeters,
    double FootprintHalfLength,
    double FootprintHalfWidth,
    ImmutableArray<SemanticZonePoly> SingleOccupancyZones,
    ImmutableArray<SemanticZonePoly> NoStopZones,
    /// <summary>KEEP_OUT rings from keepout.json — plans that sweep these are rejected.</summary>
    ImmutableArray<SemanticZonePoly> KeepoutZones = default,
    /// <summary>How far the robot may drift sideways off its proposed path and stay inside what it reserved.</summary>
    double PathToleranceMeters = 0.15,
    /// <summary>See <see cref="TrafficOptions.SemanticLaneHalfWidthMeters"/>. 0: discs only.</summary>
    double LaneHalfWidthMeters = 0,
    /// <summary>See <see cref="TrafficOptions.SemanticZoneMarginMeters"/>. Null: zones use <see cref="ReserveRadiusMeters"/>.</summary>
    double? ZoneMarginMeters = null,
    /// <summary>The bundle's zone partition (<c>traffic_zones.json</c>); empty on maps drawn for the cell model.</summary>
    ImmutableArray<TrafficZone> TrafficZones = default,
    /// <summary>See <see cref="TrafficOptions.SemanticResourceModel"/>: zone-chain asked for by the host.</summary>
    bool ZoneChain = false,
    /// <summary>"Zones" model: only traffic zones are resources (cells are the robot gate's permit).</summary>
    bool ZonesOnly = false,
    /// <summary>"Zones" model: at most this many zones added to a window past the ones the body is in (safety cap).</summary>
    int ZoneLookahead = 4,
    /// <summary>How far the body centre is ahead of the turning centre (the pose); RBT-001 0.05 m.</summary>
    double FootprintCenterOffset = 0,
    /// <summary>"Zones" model: a zone ahead is asked for once the body would touch it within this distance.</summary>
    double ZoneRequestMeters = 0.6,
    /// <summary>"Zones" model: margin around the body (localization) when testing which zones it touches.</summary>
    double BodyMarginMeters = 0.05)
{
    /// <summary>Zone occupancy only: needs the zone partition (and the zone-chain rules that come with it).</summary>
    public bool UsesZonesOnly => ZonesOnly && UsesZoneChain;

    /// <summary>
    /// What two robots may not hold at once. Everything in the cell model; in the "Zones" model only the traffic zones
    /// (cells and single-occupancy zones are in a grant only so the robot gate lets the robot drive there).
    /// </summary>
    public bool IsConflictResource(string resourceId) =>
        !UsesZonesOnly
        || (resourceId.StartsWith("zone:", StringComparison.Ordinal) && Traffic.TrafficZones.Find(TrafficZones, resourceId) is not null);

    /// <summary>
    /// Zone-chain model: on top of the swept cells, every path sample holds the traffic zone its centre is in, and a
    /// robot standing still holds the zone it stands in. Needs both the host setting and a zone partition in the bundle.
    /// </summary>
    public bool UsesZoneChain => ZoneChain && !TrafficZones.IsDefaultOrEmpty;

    /// <summary>
    /// Circumscribed radius of the (padded) footprint around the turning centre: covers the robot at any heading, so
    /// turning in place (a body centre ahead of the turning centre swings its nose wider).
    /// </summary>
    public double FootprintRadiusMeters =>
        Math.Sqrt(Math.Pow(FootprintHalfLength + Math.Abs(FootprintCenterOffset), 2) + FootprintHalfWidth * FootprintHalfWidth);

    public double EffectiveCellSize => Math.Max(0.1, CellSizeMeters);

    /// <summary>Spacing of the samples taken along a path: consecutive samples are at most this far apart.</summary>
    public double SampleStepMeters => EffectiveCellSize / 4.0;

    /// <summary>
    /// Disc radius reserved around every path sample: footprint + path tolerance + half a sample step, so the
    /// footprint anywhere between two samples (at any heading, up to the tolerance off the path) is covered.
    /// </summary>
    public double ReserveRadiusMeters =>
        FootprintRadiusMeters + Math.Max(0, PathToleranceMeters) + SampleStepMeters / 2.0;

    /// <summary>
    /// Disc radius at which a path sample counts as entering a single-occupancy zone. With a zone margin it is the
    /// body (any heading) plus that margin, not the full path-tolerance reserve: a robot that drives past a zone's edge,
    /// or stands next to it, must not lock the whole zone for everyone. Never below what the robot gate checks
    /// (footprint + its stop margin), so a granted plan never puts the body in a zone that was not granted.
    /// </summary>
    public double ZoneReserveRadiusMeters =>
        ZoneMarginMeters is { } m
            // Half length, not the any-heading circle: a robot parked 0.245 m below MAP-ONE-V013 ZONE-SINGLE-CENTER
            // (EP-PARKING-B) held that zone and the other robot waited for it forever (2026-11-22). The robot gate
            // (semantic_traffic_client.footprint_resources) tests zones with the same half length + its stop margin.
            ? Math.Min(ReserveRadiusMeters, Math.Max(FootprintHalfLength, FootprintHalfWidth) + Math.Max(0, m) + SampleStepMeters / 2.0)
            : ReserveRadiusMeters;
}

public sealed record SemanticZonePoly(
    string Code,
    ImmutableArray<(double X, double Y)> Ring,
    /// <summary>
    /// Single-occupancy area with a queue point (zone policy <c>queueEndpointCode</c>): while another robot is in the
    /// area, a robot sent to an endpoint inside it waits at this endpoint first. Null: it waits on the lane before the
    /// area (the prefix grant never ends inside a single-occupancy zone).
    /// </summary>
    string? QueueEndpointCode = null);

public sealed record SemanticPlanPose(double X, double Y, double Yaw);

public sealed record SemanticPlanProposeRequest(
    Guid RequestId,
    Guid RobotId,
    string RobotCode,
    string SemanticMapFingerprint,
    long PlanRevision,
    ImmutableArray<SemanticPlanPose> Poses,
    SemanticPlanPose? Goal,
    Guid? JobStepId,
    Guid? JobId,
    int Priority = 0,
    /// <summary>Robot-computed hash of the proposed path, echoed in the grant so the robot knows which plan it covers.</summary>
    string? PlanHash = null,
    /// <summary>The backend NAVIGATE this plan executes; the grant is tied to it.</summary>
    Guid? CommandId = null);

/// <summary>
/// Pure geometry for zone + swept-cell resources (no IO). The robot gateway (semantic_traffic_client.py) runs the
/// same arithmetic to know which cells a grant covers; both sides are checked against semantic_cells_vectors.json.
/// </summary>
public static class SemanticReservation
{
    public static bool PointInRing(double x, double y, ImmutableArray<(double X, double Y)> ring)
    {
        var n = ring.Length;
        if (n < 3)
        {
            return false;
        }

        var inside = false;
        for (int i = 0, j = n - 1; i < n; j = i++)
        {
            var (xi, yi) = ring[i];
            var (xj, yj) = ring[j];
            if (((yi > y) != (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) is 0 ? 1e-15 : (yj - yi)) + xi))
            {
                inside = !inside;
            }
        }

        return inside;
    }

    /// <summary>A disc touches a polygon: its centre is inside, or an edge passes within the radius.</summary>
    public static bool DiscHitsZone(double x, double y, double radius, ImmutableArray<(double X, double Y)> ring)
    {
        if (PointInRing(x, y, ring))
        {
            return true;
        }

        for (int i = 0, j = ring.Length - 1; i < ring.Length; j = i++)
        {
            if (PointToSegmentDistance(x, y, ring[j].X, ring[j].Y, ring[i].X, ring[i].Y) <= radius)
            {
                return true;
            }
        }

        return false;
    }

    public static string CellId(int ix, int iy) => string.Create(CultureInfo.InvariantCulture, $"cell:{ix}:{iy}");

    /// <summary>Every grid cell the disc touches (exact: distance from the centre to the cell square ≤ radius).</summary>
    public static void DiscCells(double x, double y, double radius, double cellSize, HashSet<string> into)
    {
        var ix0 = (int)Math.Floor((x - radius) / cellSize);
        var ix1 = (int)Math.Floor((x + radius) / cellSize);
        var iy0 = (int)Math.Floor((y - radius) / cellSize);
        var iy1 = (int)Math.Floor((y + radius) / cellSize);
        for (var ix = ix0; ix <= ix1; ix++)
        {
            for (var iy = iy0; iy <= iy1; iy++)
            {
                var dx = Math.Max(Math.Max(ix * cellSize - x, 0), x - (ix + 1) * cellSize);
                var dy = Math.Max(Math.Max(iy * cellSize - y, 0), y - (iy + 1) * cellSize);
                if (dx * dx + dy * dy <= radius * radius)
                {
                    into.Add(CellId(ix, iy));
                }
            }
        }
    }

    /// <summary>
    /// Every grid cell the body of a robot standing still at (x, y) touches, grown by <paramref name="margin"/>. With a
    /// known heading that is the rectangle of the body at that heading (exact: the cell square and the rectangle
    /// overlap); without one the circle that covers the body at any heading. A robot that stands still does not turn
    /// before its next grant (the plan's start reserves the circle then), so the rectangle is all it can touch. The
    /// circle made two robots parked 0.72 m apart (MAP-ONE-V015 EP-PARKING-A / -B) block each other's way out.
    /// </summary>
    public static void StandingCells(
        SemanticTrafficPolicy policy, double x, double y, double? yaw, double margin, HashSet<string> into)
    {
        margin = Math.Max(0, margin);
        if (yaw is not double heading)
        {
            DiscCells(x, y, policy.FootprintRadiusMeters + margin, policy.EffectiveCellSize, into);
            return;
        }

        RectCellsExact(x, y, heading, policy.FootprintHalfLength + margin, policy.FootprintHalfWidth + margin,
            policy.EffectiveCellSize, into);
    }

    /// <summary>Every grid cell whose square overlaps the oriented rectangle (separating axis test, touching counts).</summary>
    public static void RectCellsExact(
        double x, double y, double heading, double halfLength, double halfWidth, double cellSize, HashSet<string> into)
    {
        var c = Math.Cos(heading);
        var s = Math.Sin(heading);
        var extentX = Math.Abs(c) * halfLength + Math.Abs(s) * halfWidth;
        var extentY = Math.Abs(s) * halfLength + Math.Abs(c) * halfWidth;
        var half = cellSize / 2.0;
        for (var ix = (int)Math.Floor((x - extentX) / cellSize); ix <= (int)Math.Floor((x + extentX) / cellSize); ix++)
        {
            for (var iy = (int)Math.Floor((y - extentY) / cellSize); iy <= (int)Math.Floor((y + extentY) / cellSize); iy++)
            {
                // World axes: the cell's own extent (half) against the rectangle's projected extent.
                var dx = (ix + 0.5) * cellSize - x;
                var dy = (iy + 0.5) * cellSize - y;
                if (Math.Abs(dx) > half + extentX || Math.Abs(dy) > half + extentY)
                {
                    continue;
                }

                // Rectangle axes: the rectangle's own extent against the cell square projected onto them.
                var cellOnAxis = half * (Math.Abs(c) + Math.Abs(s));
                if (Math.Abs(dx * c + dy * s) > halfLength + cellOnAxis || Math.Abs(-dx * s + dy * c) > halfWidth + cellOnAxis)
                {
                    continue;
                }

                into.Add(CellId(ix, iy));
            }
        }
    }

    /// <summary>
    /// Points along the path at most <paramref name="step"/> apart, until the travelled distance passes the horizon.
    /// </summary>
    public static List<(double X, double Y)> SamplePath(ImmutableArray<SemanticPlanPose> poses, double step, double horizon)
    {
        var samples = new List<(double X, double Y)>();
        if (poses.IsDefaultOrEmpty)
        {
            return samples;
        }

        samples.Add((poses[0].X, poses[0].Y));
        var traveled = 0.0;
        for (var i = 1; i < poses.Length && traveled <= horizon; i++)
        {
            var (ax, ay) = (poses[i - 1].X, poses[i - 1].Y);
            var (bx, by) = (poses[i].X, poses[i].Y);
            var len = Math.Sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay));
            if (len <= 0)
            {
                continue;
            }

            var n = (int)Math.Ceiling(len / step);
            for (var k = 1; k <= n; k++)
            {
                var t = (double)k / n;
                samples.Add((ax + (bx - ax) * t, ay + (by - ay) * t));
            }

            traveled += len;
        }

        return samples;
    }

    /// <summary>Zones and cells the robot sweeps along the first <c>HorizonMeters</c> of its proposed path.</summary>
    public static ImmutableArray<string> CollectResources(
        SemanticTrafficPolicy policy,
        ImmutableArray<SemanticPlanPose> poses,
        bool narrow = false)
    {
        if (poses.IsDefaultOrEmpty)
        {
            return [];
        }

        if (policy.UsesZonesOnly)
        {
            return ZoneWindow(policy, poses);
        }

        var horizon = Math.Max(policy.EffectiveCellSize, policy.HorizonMeters);
        var resources = new HashSet<string>(StringComparer.Ordinal);
        foreach (var sample in SweptSamples(policy, poses, horizon, narrow))
        {
            resources.UnionWith(sample.Resources);
        }

        return resources.OrderBy(x => x, StringComparer.Ordinal).ToImmutableArray();
    }

    /// <summary>
    /// "Zones" model (lab 2026-11-28): what a robot holds from where it stands along its plan.
    /// <list type="bullet">
    /// <item>The body is its real rectangle (per robot, centre offset included) grown by <c>BodyMarginMeters</c>, at the
    /// heading it drives; the turning circle only where it turns (start, sharp bend, final turn). The any-heading disc
    /// everywhere locked two or three zones in a 0.77 m corridor.</item>
    /// <item>A zone ahead is asked for only when the body would touch it within <c>ZoneRequestMeters</c> (just in time,
    /// not "+1 zone" whatever its distance).</item>
    /// <item>A corridor (Transit) is taken in one piece, through to the first sample where the body lies only in zones a
    /// robot may stop in (or the goal); when that cannot be held the window ends before the corridor. Two robots then
    /// never meet inside a corridor. A robot already in a corridor always holds on through to the next stop.</item>
    /// </list>
    /// For the robot gate (permit grid): the cells of the held zones, the body's cells along the windowed path clipped to
    /// held zones (never into a zone it does not hold), the body's cells where it stands, and every single-occupancy zone.
    /// </summary>
    /// <param name="shortOf">Filled with the corridor (free, but not to be had through to where the robot may stop) the window
    /// ends before: the robot stays out of it with its whole body.</param>
    /// <param name="mayEnterAgain">Whether the robot, at the sample before, may go into a zone it holds but is not in there (its
    /// margin brushed the zone earlier on the way): it was never asked for as a place to drive to.</param>
    /// <param name="endsAt">Told where the window ends (the last sample the robot may drive to).</param>
    public static ImmutableArray<string> ZoneWindow(
        SemanticTrafficPolicy policy,
        ImmutableArray<SemanticPlanPose> poses,
        double? startYaw = null,
        Func<string, bool>? canTake = null,
        ICollection<string>? blocked = null,
        IReadOnlySet<string>? alreadyGranted = null,
        Func<string, bool>? passable = null,
        Func<string, double, double, IReadOnlyList<double>, bool>? passClear = null,
        ICollection<string>? shortOf = null,
        Action<double, double>? endsAt = null,
        Func<string, double, double, IReadOnlySet<string>, bool>? mayEnterAgain = null)
    {
        // Pass-by (sim V029 2026-11-29): a stop slot a parked robot holds may be brushed by the margin of a robot driving
        // past it, never entered by its body. It is not taken (no zone id, none of its cells), only the passing body's
        // cells along the path are allowed; the parked robot's body (+0.10 m) lies inside its slot, so >= 0.10 m stays
        // between the two. Without it a robot turning out of QUEUE-B waited for good beside a robot parked at PARKING-A.
        var passBy = new HashSet<string>(StringComparer.Ordinal);
        WindowPath? pathRef = null;
        // Its bare body may also enter the slot where it stays clear of the robots standing in it (passClear: its own
        // rectangle at the headings it has at the sample, SlotPassBodyClearance from their padded bodies). Sim PR2 2026-12-01:
        // turning from EAST-N up to QI the body clipped PARKING-A's corner by 0.1 m, 0.24 m from the failed robot parked
        // there, and waited for good (a failed robot never leaves). Prod 2026-12-21/23: a disc of the turning radius was
        // compared here instead, 6-13 cm wider than the body on the side that passes; every drive to QI past a robot
        // parked at PARKING-A was refused with 12-15 cm of real room, and only a manual rescue got it through.
        bool BareIntrudes(string code, int sample) =>
            pathRef is not null && pathRef.BareBodyZones(sample).Contains(code)
            && !(passClear is not null && pathRef.Point(sample) is var (px, py) && passClear(code, px, py, pathRef.Headings(sample)));
        bool Passes(string code, int sample) =>
            passable is not null && passable(code) && pathRef is not null && !BareIntrudes(code, sample);
        // Zones its current grant already gives it are not "asked for": no request distance, no cap. Dropping one ahead
        // because the plan moved (pose from a 1 Hz heartbeat, up to 0.4 m stale) handed it to the other robot while this
        // one was already driving in (sim V029 2026-11-29: a nose 15 cm into LANE-DOWN that the other robot then held).
        bool IsNew(string code) => alreadyGranted is null || !alreadyGranted.Contains(code);
        bool Takeable(IEnumerable<string> codes, int sample)
        {
            if (canTake is null)
            {
                return true;
            }

            var refused = codes.Where(c => !canTake(c) && !passBy.Contains(c)).ToList();
            var passing = refused.Where(c => Passes(c, sample)).ToList();
            passBy.UnionWith(passing);
            refused.RemoveAll(passing.Contains);
            foreach (var c in refused)
            {
                blocked?.Add(c);
            }

            return refused.Count == 0;
        }
        var path = WindowPath.Of(policy, poses, startYaw);
        pathRef = path;
        var n = path.Count;
        var held = new HashSet<string>(path.BodyZones(0), StringComparer.Ordinal);
        var inWindow = new List<int> { 0 };
        var added = 0;
        var through = !IsStopSet(policy, held);
        var i = 1;
        // Where it stands too: turning there may sweep into a zone another robot holds (sim V029 2026-11-29: a robot
        // about to turn at QUEUE-B took PARKING-A, where the other robot was parked). Then it gets nothing more than it
        // holds and its start sweep is clipped like the rest; it waits there for the zone.
        var stands = startYaw is double standingYaw
            ? ObbZoneCodes(policy, poses[0].X, poses[0].Y, standingYaw, StandingZoneMarginMeters)
            : path.BodyZones(0);
        var startRefused = canTake is null ? [] : held.Where(c => !canTake(c)).ToList();
        foreach (var c in startRefused.Where(c => Passes(c, 0)).ToList())
        {
            passBy.Add(c);
            held.Remove(c);
            startRefused.Remove(c);
        }

        if (startRefused.Count > 0)
        {
            foreach (var c in startRefused)
            {
                blocked?.Add(c);
            }

            held.ExceptWith(startRefused);
            // It does not turn before it has them all, so the other zones the turn would sweep are not taken either: a robot in
            // QUEUE-A held LANE-DOWN for a turn it could not make while the other one was in INBOUND, and that one needed
            // LANE-DOWN to get out of it (found 2026-12-23, trips QUEUE-A -> OUTBOUND and INBOUND -> PARKING-B).
            if (canTake is not null && startYaw is not null)
            {
                held.RemoveWhere(c => IsNew(c) && !stands.Contains(c));
            }

            i = n;
        }

        // Zones it is in (its body, not only the margin round it) or was let into; and those it only brushes on its way.
        var entered = new HashSet<string>(stands, StringComparer.Ordinal);
        var onlyBrushed = new HashSet<string>(StringComparer.Ordinal);

        while (i < n)
        {
            var need = path.BodyZones(i);
            // A slot passed by: only while the body stays out of it. From here on it waits for the robot in there.
            if (need.Where(c => passBy.Contains(c) && BareIntrudes(c, i)).ToList() is { Count: > 0 } notPast)
            {
                foreach (var c in notPast)
                {
                    blocked?.Add(c);
                }

                break;
            }

            need = need.Where(c => !passBy.Contains(c)).ToHashSet(StringComparer.Ordinal);
            var extra = need.Where(c => !held.Contains(c)).ToList();
            if (!through && mayEnterAgain is not null)
            {
                var (before, bare) = (path.BodyZones(i - 1), path.BareBodyZones(i));
                var (bx, by) = path.Point(i - 1);
                string? refusedAgain = null;
                foreach (var c in need.Where(c => held.Contains(c) && (!before.Contains(c) || (bare.Contains(c) && !entered.Contains(c)))))
                {
                    if (!mayEnterAgain(c, bx, by, held))
                    {
                        refusedAgain = c;
                        break;
                    }

                    if (bare.Contains(c))
                    {
                        entered.Add(c);
                    }
                }

                if (refusedAgain is not null)
                {
                    // It stays out of the zone with its margin too. Brushed earlier on the way: held for that, but only the
                    // cells of the body passing there; else it is not this robot's at all.
                    shortOf?.Add(refusedAgain);
                    while (inWindow.Count > 1 && path.BodyZones(inWindow[^1]).Contains(refusedAgain))
                    {
                        inWindow.RemoveAt(inWindow.Count - 1);
                    }

                    if (stands.Contains(refusedAgain) || inWindow.Skip(1).Any(k => path.BodyZones(k).Contains(refusedAgain)))
                    {
                        onlyBrushed.Add(refusedAgain);
                    }
                    else
                    {
                        held.Remove(refusedAgain);
                    }

                    break;
                }
            }

            if (extra.Count == 0)
            {
                inWindow.Add(i);
                if (through && IsStopSet(policy, need))
                {
                    through = false;
                }

                i++;
                continue;
            }

            if (!through && path.Distance[i] > policy.ZoneRequestMeters && extra.Any(IsNew))
            {
                break;
            }

            // Slots passed on a way that is not granted are not passed: a robot waiting far away kept the robot in such a slot
            // from leaving it ("passed by another"), and waited for it to leave (found 2026-12-23, trips QI -> QUEUE-A).
            var passedBefore = passBy.ToList();
            void NotPassed()
            {
                passBy.Clear();
                passBy.UnionWith(passedBefore);
            }

            if (!Takeable(extra, i))
            {
                // Taken by another robot: the window (and the gate) ends before it.
                NotPassed();
                break;
            }

            // Slots it only passes by are not taken.
            extra.RemoveAll(passBy.Contains);
            need.ExceptWith(passBy);
            if (extra.Count == 0)
            {
                inWindow.Add(i);
                i++;
                continue;
            }

            if (through || extra.Any(c => IsTransit(policy, c)))
            {
                // One piece, through to where it may stop.
                var tentative = new HashSet<string>(held, StringComparer.Ordinal);
                tentative.UnionWith(need);
                var run = new List<int> { i };
                var j = i;
                var stop = IsStopSet(policy, need);
                while (!stop && j + 1 < n)
                {
                    j++;
                    var nj = path.BodyZones(j);
                    if (!Takeable(nj.Where(c => !tentative.Contains(c)).ToList(), j)
                        || nj.Any(c => passBy.Contains(c) && BareIntrudes(c, j)))
                    {
                        stop = false;
                        tentative.Clear();
                        break;
                    }

                    nj = nj.Where(c => !passBy.Contains(c)).ToHashSet(StringComparer.Ordinal);
                    tentative.UnionWith(nj);
                    run.Add(j);
                    stop = IsStopSet(policy, nj);
                }

                var newCount = tentative.Count(c => !held.Contains(c) && IsNew(c));
                // A corridor run is all or nothing and ends at the first zone it may stop in: no cap on its size (a cap of
                // 4 kept a robot at the INBOUND edge for good: NORTH + LANE-DOWN + SOUTH + ROOM-A + the zone its turn
                // brushes are 5; sim V029 2026-11-29).
                if (tentative.Count == 0 || !Takeable(tentative.Where(c => !held.Contains(c)), i))
                {
                    foreach (var c in extra)
                    {
                        shortOf?.Add(c);
                    }

                    NotPassed();
                    break;
                }

                held = tentative;
                entered.UnionWith(tentative);
                added += newCount;
                inWindow.AddRange(run);
                through = false;
                i = j + 1;
                continue;
            }

            if (added + extra.Count(IsNew) > policy.ZoneLookahead)
            {
                break;
            }

            held.UnionWith(extra);
            added += extra.Count(IsNew);
            inWindow.Add(i);
            i++;
        }

        // The window may also end for another reason before a zone it only brushed on the way here: its cells would let the
        // robot drive on into that zone all the same.
        if (mayEnterAgain is not null)
        {
            foreach (var c in held.Where(c => !onlyBrushed.Contains(c) && !stands.Contains(c)
                                              && !inWindow.Any(k => path.BareBodyZones(k).Contains(c))).ToList())
            {
                for (var k = inWindow[^1] + 1; k < n; k++)
                {
                    if (path.BareBodyZones(k).Contains(c))
                    {
                        var (kx, ky) = path.Point(k - 1);
                        if (!mayEnterAgain(c, kx, ky, held))
                        {
                            onlyBrushed.Add(c);
                            shortOf?.Add(c);
                        }

                        break;
                    }
                }
            }
        }

        var (endX, endY) = path.Point(inWindow[^1]);
        endsAt?.Invoke(endX, endY);
        var set = new HashSet<string>(StringComparer.Ordinal);
        foreach (var code in held)
        {
            set.Add(Traffic.TrafficZones.ResourceIdOf(code));
        }

        ZoneCells(policy, held.Where(c => !onlyBrushed.Contains(c)).ToHashSet(StringComparer.Ordinal), set);
        if (onlyBrushed.Count > 0)
        {
            // Nor the cells of its other zones that reach over the edge of one it only brushes: 5 cm of its nose in there and
            // it would count as being in it.
            set.RemoveWhere(rid => CellIndex(rid) is var (ix, iy) && CellReachesInto(policy, ix, iy, onlyBrushed));
        }

        var body = new HashSet<string>(StringComparer.Ordinal);
        foreach (var k in inWindow)
        {
            path.BodyCells(k, policy.SampleStepMeters / 2.0, body);
        }

        var allowed = new HashSet<string>(held, StringComparer.Ordinal);
        allowed.UnionWith(passBy);
        // A cell is a zone's by its centre, and a zone edge may cut a cell in two: the body (+ the gate's margin) can
        // overlap a cell of a FREE zone next to it without touching that zone (sim V029 2026-11-29: PARKING-A's edge at
        // x = 3.85, the middle of a cell; the robot stood frozen). Free zones are fine (another robot that wants one sees
        // this body in it); only cells of zones another robot may hold are kept out.
        set.UnionWith(body.Where(cell => CellTouchesHeldOrFree(policy, cell, allowed, canTake)));
        foreach (var code in passBy)
        {
            set.Add(PassByResourceOf(code));
        }
        // Where it stands: its body there (at its heading) is its own, whatever zone the cells lie in.
        path.StandingCells(policy.SampleStepMeters / 2.0, set);
        foreach (var so in policy.SingleOccupancyZones)
        {
            set.Add($"zone:{so.Code}");
        }

        return set.OrderBy(x => x, StringComparer.Ordinal).ToImmutableArray();
    }

    /// <summary>"Zones" model: the zone sequence along the plan's centre line (no body): the robot's route on the zone graph.</summary>
    public static ImmutableArray<string> ZoneRoute(SemanticTrafficPolicy policy, ImmutableArray<SemanticPlanPose> poses)
    {
        var route = new List<string>();
        foreach (var (x, y) in SamplePath(poses, policy.SampleStepMeters, double.MaxValue))
        {
            if (Traffic.TrafficZones.ZoneAt(policy.TrafficZones, x, y) is { } z && (route.Count == 0 || route[^1] != z.Code))
            {
                route.Add(z.Code);
            }
        }

        return route.ToImmutableArray();
    }

    /// <summary>
    /// "Zones" model: the whole plan as the zones the body touches at each sample, for <see cref="SafeState"/>; null when
    /// the map has more zones than fit in a mask.
    /// </summary>
    public static SafeState.Way? SafeStateWay(SemanticTrafficPolicy policy, ImmutableArray<SemanticPlanPose> poses)
    {
        if (policy.TrafficZones.IsDefaultOrEmpty || policy.TrafficZones.Length > SafeState.MaxZones || poses.IsDefaultOrEmpty)
        {
            return null;
        }

        var path = WindowPath.Of(policy, poses, poses[0].Yaw);
        var points = ImmutableArray.CreateBuilder<(double X, double Y)>(path.Count);
        var zones = ImmutableArray.CreateBuilder<ulong>(path.Count);
        var mayStop = ImmutableArray.CreateBuilder<bool>(path.Count);
        for (var i = 0; i < path.Count; i++)
        {
            var body = path.BodyZones(i);
            points.Add(path.Point(i));
            zones.Add(ZoneMask(policy, body));
            mayStop.Add(IsStopSet(policy, body));
        }

        return new SafeState.Way(points.MoveToImmutable(), zones.MoveToImmutable(), mayStop.MoveToImmutable());
    }

    /// <summary>The zones (by code) as bits, in the order the map lists them.</summary>
    public static ulong ZoneMask(SemanticTrafficPolicy policy, IEnumerable<string> codes)
    {
        ulong mask = 0;
        foreach (var code in codes)
        {
            for (var k = 0; k < policy.TrafficZones.Length; k++)
            {
                if (string.Equals(policy.TrafficZones[k].Code, code, StringComparison.Ordinal))
                {
                    mask |= 1UL << k;
                    break;
                }
            }
        }

        return mask;
    }

    private static bool IsTransit(SemanticTrafficPolicy policy, string code) =>
        Traffic.TrafficZones.Find(policy.TrafficZones, code)?.Kind == TrafficZoneKind.Transit;

    /// <summary>A body touching only these zones may stop there: none of them is a corridor.</summary>
    private static bool IsStopSet(SemanticTrafficPolicy policy, IEnumerable<string> codes) =>
        codes.All(c => !IsTransit(policy, c));

    /// <summary>A permit cell belongs to a held zone (or to no zone) by its centre: never reaches into a zone not held.</summary>
    private static bool CellTouchesHeldOrFree(
        SemanticTrafficPolicy policy, string cellId, HashSet<string> held, Func<string, bool>? takeable = null)
    {
        var parts = cellId.Split(':');
        if (parts.Length != 3 || !int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var ix)
            || !int.TryParse(parts[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out var iy))
        {
            return true;
        }

        // By the cell's centre (sim V029 2026-11-29): a cell kept for a corner in a held zone reached up to 0.10 m into
        // the zone beside it, the gate let the body follow, and the robot then "touched" a corridor the other robot held.
        var c = policy.EffectiveCellSize;
        var z = Traffic.TrafficZones.ZoneAt(policy.TrafficZones, (ix + 0.5) * c, (iy + 0.5) * c);
        return z is null || held.Contains(z.Code) || (takeable is not null && takeable(z.Code));
    }

    /// <summary>
    /// "Zones" model: margin around the body of a robot standing still when it TAKES the zones it touches (smaller than
    /// the robot gate's stop margin of 0.05 m, so a robot stopped at the edge of what it holds does not take the next
    /// zone). Letting a zone go keeps the localization margin.
    /// </summary>
    public const double StandingZoneMarginMeters = 0.02;

    /// <summary>The column and row of a "cell:x:y" id, or null for any other resource.</summary>
    public static (int X, int Y)? CellIndex(string resourceId)
    {
        if (!resourceId.StartsWith("cell:", StringComparison.Ordinal))
        {
            return null;
        }

        var parts = resourceId.Split(':');
        return parts.Length == 3 && int.TryParse(parts[1], out var x) && int.TryParse(parts[2], out var y) ? (x, y) : null;
    }

    /// <summary>The cell lies at least partly in one of the zones.</summary>
    public static bool CellReachesInto(SemanticTrafficPolicy policy, int ix, int iy, IReadOnlySet<string> zones)
    {
        const double inset = 0.001;
        var cell = policy.EffectiveCellSize;
        ReadOnlySpan<(double X, double Y)> at = [(0.5, 0.5), (inset, inset), (1 - inset, inset), (inset, 1 - inset), (1 - inset, 1 - inset)];
        foreach (var (fx, fy) in at)
        {
            if (Traffic.TrafficZones.ZoneAt(policy.TrafficZones, (ix + fx) * cell, (iy + fy) * cell) is { } z && zones.Contains(z.Code))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>A grant passes by this slot (not a conflict resource; marks the slot's cells as allowed for the gate).</summary>
    public static string PassByResourceOf(string zoneCode) => $"pass:{zoneCode}";

    /// <summary>|a - b| wrapped to [0, pi].</summary>
    public static double AngleGap(double a, double b) => Math.Abs(Math.IEEERemainder(a - b, 2 * Math.PI));

    /// <summary>Plan samples with the distance driven to each and the heading the body has there.</summary>
    private sealed class WindowPath
    {
        private const double StartTurnRad = 0.35;
        private const double BendTurnRad = 0.5;
        private const double BendBackMeters = 0.15;
        private const double BendAheadMeters = 0.30;
        private const double GoalTurnRad = 0.35;
        private const double ReverseMaxMeters = 0.6;
        private const double ReverseMinRad = 2.5;

        private readonly SemanticTrafficPolicy _policy;
        private readonly List<(double X, double Y)> _pts;
        private readonly double[] _heading;
        private readonly bool[] _turn;
        private readonly double[] _turnFrom;
        private readonly double[] _turnTo;
        private readonly double _startYaw;
        private readonly HashSet<string>?[] _zones;

        public double[] Distance { get; }

        public int Count => _pts.Count;

        private WindowPath(SemanticTrafficPolicy policy, List<(double X, double Y)> pts, double startYaw, double goalYaw)
        {
            _policy = policy;
            _pts = pts;
            var n = pts.Count;
            Distance = new double[n];
            _heading = new double[n];
            _turn = new bool[n];
            _turnFrom = new double[n];
            _turnTo = new double[n];
            _startYaw = startYaw;
            _zones = new HashSet<string>?[n];
            for (var i = 1; i < n; i++)
            {
                Distance[i] = Distance[i - 1] + Math.Sqrt(Math.Pow(pts[i].X - pts[i - 1].X, 2) + Math.Pow(pts[i].Y - pts[i - 1].Y, 2));
            }

            // Heading of travel: towards the first sample at least 5 cm ahead (the last ones keep the arrival heading).
            var last = startYaw;
            for (var i = 0; i < n; i++)
            {
                var k = i + 1;
                while (k < n && Distance[k] - Distance[i] < 0.05)
                {
                    k++;
                }

                if (k < n)
                {
                    last = Math.Atan2(pts[k].Y - pts[i].Y, pts[k].X - pts[i].X);
                }

                _heading[i] = last;
            }

            // A short straight line driven backwards (STEP_BACK): the body faces against the way it goes, no turn at all.
            if (n > 1 && Distance[n - 1] <= ReverseMaxMeters && AngleGap(startYaw, _heading[0]) > ReverseMinRad)
            {
                for (var i = 0; i < n; i++)
                {
                    _heading[i] = startYaw;
                }

                return;
            }

            for (var i = 0; i < n; i++)
            {
                var a = i;
                while (a > 0 && Distance[i] - Distance[a] < BendBackMeters)
                {
                    a--;
                }

                var b = i;
                while (b < n - 1 && Distance[b] - Distance[i] < BendAheadMeters)
                {
                    b++;
                }

                _turn[i] = AngleGap(_heading[a], _heading[b]) > BendTurnRad;
                (_turnFrom[i], _turnTo[i]) = (_heading[a], _heading[b]);
            }

            // Turning on the spot at the start (Nav2 rotates to the path heading first) and at the goal (final yaw).
            if (n > 0 && AngleGap(startYaw, _heading[0]) > StartTurnRad)
            {
                _turn[0] = true;
                (_turnFrom[0], _turnTo[0]) = (startYaw, _heading[0]);
            }

            if (n > 0 && AngleGap(_heading[n - 1], goalYaw) > GoalTurnRad)
            {
                _turn[n - 1] = true;
                (_turnFrom[n - 1], _turnTo[n - 1]) = (_heading[n - 1], goalYaw);
            }

            // The body stands at its real heading where it starts, not the path's.
            if (n > 0 && !_turn[0])
            {
                _heading[0] = startYaw;
            }
        }

        /// <summary>
        /// A STEP_BACK maneuver (lab 2026-11-30): backing off, a turn in place, maybe backing on at the new heading. The
        /// poses carry the body's heading (it drives against it), so the samples take the pose headings and the turn is
        /// swept where the heading changes on the spot. Null when the plan is not one (driven forwards, or long).
        /// </summary>
        private static WindowPath? Maneuver(SemanticTrafficPolicy policy, ImmutableArray<SemanticPlanPose> poses)
        {
            if (poses.Length < 2)
            {
                return null;
            }

            var length = 0.0;
            var backwards = 0.0;
            for (var i = 1; i < poses.Length; i++)
            {
                var dx = poses[i].X - poses[i - 1].X;
                var dy = poses[i].Y - poses[i - 1].Y;
                var d = Math.Sqrt(dx * dx + dy * dy);
                length += d;
                if (d > 1e-4 && AngleGap(Math.Atan2(dy, dx), poses[i - 1].Yaw) > ReverseMinRad)
                {
                    backwards += d;
                }
            }

            // Every metre of it driven backwards, and short: a STEP_BACK (a forward plan's yaws follow the way it goes).
            if (length > ManeuverMaxMeters || length < 0.02 || backwards < length - 0.02)
            {
                return null;
            }

            var pts = new List<(double X, double Y)>();
            var heading = new List<double>();
            var turnFrom = new List<double>();
            var turnTo = new List<double>();
            var turn = new List<bool>();
            pts.Add((poses[0].X, poses[0].Y));
            heading.Add(poses[0].Yaw);
            turn.Add(false);
            turnFrom.Add(poses[0].Yaw);
            turnTo.Add(poses[0].Yaw);
            for (var i = 1; i < poses.Length; i++)
            {
                var (a, b) = (poses[i - 1], poses[i]);
                var d = Math.Sqrt(Math.Pow(b.X - a.X, 2) + Math.Pow(b.Y - a.Y, 2));
                if (d < 1e-4)
                {
                    if (AngleGap(a.Yaw, b.Yaw) > 1e-3)
                    {
                        // Turn on the spot: the sample where it stands sweeps from one heading to the other.
                        pts.Add((b.X, b.Y));
                        heading.Add(b.Yaw);
                        turn.Add(true);
                        turnFrom.Add(a.Yaw);
                        turnTo.Add(b.Yaw);
                    }

                    continue;
                }

                var steps = Math.Max(1, (int)Math.Ceiling(d / policy.SampleStepMeters));
                for (var k = 1; k <= steps; k++)
                {
                    pts.Add((a.X + (b.X - a.X) * k / steps, a.Y + (b.Y - a.Y) * k / steps));
                    heading.Add(a.Yaw);
                    turn.Add(false);
                    turnFrom.Add(a.Yaw);
                    turnTo.Add(a.Yaw);
                }
            }

            return new WindowPath(policy, pts, [.. heading], [.. turn], [.. turnFrom], [.. turnTo]);
        }

        /// <summary>The longest plan read as a STEP_BACK maneuver (0.50 m back + a turn + 0.40 m back on).</summary>
        private const double ManeuverMaxMeters = 0.95;

        private WindowPath(SemanticTrafficPolicy policy, List<(double X, double Y)> pts, double[] heading, bool[] turn,
            double[] turnFrom, double[] turnTo)
        {
            _policy = policy;
            _pts = pts;
            var n = pts.Count;
            Distance = new double[n];
            for (var i = 1; i < n; i++)
            {
                Distance[i] = Distance[i - 1] + Math.Sqrt(Math.Pow(pts[i].X - pts[i - 1].X, 2) + Math.Pow(pts[i].Y - pts[i - 1].Y, 2));
            }

            _heading = heading;
            _turn = turn;
            _turnFrom = turnFrom;
            _turnTo = turnTo;
            _startYaw = heading[0];
            _zones = new HashSet<string>?[n];
        }

        public static WindowPath Of(SemanticTrafficPolicy policy, ImmutableArray<SemanticPlanPose> poses, double? startYaw)
        {
            if (Maneuver(policy, poses) is { } maneuver)
            {
                return maneuver;
            }

            var pts = SamplePath(poses, policy.SampleStepMeters, double.MaxValue);
            if (pts.Count == 0)
            {
                pts.Add((poses[0].X, poses[0].Y));
            }

            var start = startYaw is double s && double.IsFinite(s) ? s : poses[0].Yaw;
            return new WindowPath(policy, pts, start, poses[^1].Yaw);
        }

        public HashSet<string> BodyZones(int i)
        {
            if (_zones[i] is { } cached)
            {
                return cached;
            }

            var (x, y) = _pts[i];
            // Where it stands (not turning) a smaller margin than the gate's stop margin: a robot the gate stopped at the
            // edge of what it holds (body + 0.05 m on that edge) must not take the zone beyond it by standing there (sim
            // V029 2026-11-29: R2 waiting at the ROOM-B edge took LANE-DOWN, and both robots locked).
            var m = i == 0 && !_turn[0] ? Math.Min(StandingZoneMarginMeters, Math.Max(0, _policy.BodyMarginMeters))
                : Math.Max(0, _policy.BodyMarginMeters);
            HashSet<string> zones;
            if (_turn[i])
            {
                // The rectangle swept from one heading to the other (shortest way), a little wider: not the full circle.
                zones = new HashSet<string>(StringComparer.Ordinal);
                foreach (var h in SweepHeadings(_turnFrom[i], _turnTo[i]))
                {
                    zones.UnionWith(ObbZoneCodes(_policy, x, y, h, m + TurnSlackMeters));
                }
            }
            else
            {
                zones = ObbZoneCodes(_policy, x, y, _heading[i], m);
            }
            _zones[i] = zones;
            return zones;
        }

        /// <summary>The turning centre at sample i.</summary>
        public (double X, double Y) Point(int i) => _pts[i];

        /// <summary>The headings the body has at sample i: one, or the whole sweep where it turns.</summary>
        public IReadOnlyList<double> Headings(int i) =>
            _turn[i] ? SweepHeadings(_turnFrom[i], _turnTo[i]).ToList() : [_heading[i]];

        /// <summary>The zones the bare body (no margin) touches at sample i, swept where it turns.</summary>
        public HashSet<string> BareBodyZones(int i)
        {
            var (x, y) = _pts[i];
            if (!_turn[i])
            {
                return ObbZoneCodes(_policy, x, y, _heading[i], 0);
            }

            var zones = new HashSet<string>(StringComparer.Ordinal);
            foreach (var h in SweepHeadings(_turnFrom[i], _turnTo[i]))
            {
                zones.UnionWith(ObbZoneCodes(_policy, x, y, h, 0));
            }

            return zones;
        }

        /// <summary>The body's cells at sample i (same shape as <see cref="BodyZones"/>), grown by <paramref name="extra"/>.</summary>
        public void BodyCells(int i, double extra, HashSet<string> into)
        {
            var (x, y) = _pts[i];
            var m = Math.Max(0, _policy.BodyMarginMeters) + extra;
            if (_turn[i])
            {
                foreach (var sweep in SweepHeadings(_turnFrom[i], _turnTo[i]))
                {
                    Rect(x, y, sweep, m + TurnSlackMeters, into);
                }

                return;
            }

            Rect(x, y, _heading[i], m, into);
        }

        /// <summary>The body where it stands, at the heading it stands at (no turn), grown by the margin.</summary>
        public void StandingCells(double extra, HashSet<string> into)
        {
            var (x, y) = _pts[0];
            Rect(x, y, _startYaw, Math.Max(0, _policy.BodyMarginMeters) + extra, into);
        }

        private void Rect(double x, double y, double h, double m, HashSet<string> into) =>
            RectCellsExact(
                x + _policy.FootprintCenterOffset * Math.Cos(h), y + _policy.FootprintCenterOffset * Math.Sin(h), h,
                _policy.FootprintHalfLength + m, _policy.FootprintHalfWidth + m, _policy.EffectiveCellSize, into);

        /// <summary>Extra margin around a turning body (the controller does not turn exactly on the spot).</summary>
        private const double TurnSlackMeters = 0.02;

        /// <summary>Headings from <paramref name="from"/> to <paramref name="to"/> the short way, at most 0.1 rad apart.</summary>
        private static IEnumerable<double> SweepHeadings(double from, double to)
        {
            var delta = Math.IEEERemainder(to - from, 2 * Math.PI);
            var steps = Math.Max(1, (int)Math.Ceiling(Math.Abs(delta) / 0.1));
            for (var k = 0; k <= steps; k++)
            {
                yield return from + delta * k / steps;
            }
        }
    }

    /// <summary>
    /// "Zones" model: the traffic zones the body rectangle at (x, y, yaw) touches, grown by <paramref name="margin"/>
    /// (centre offset applied; zone precedence applies). Points every 2 cm on its outline plus an inner grid.
    /// </summary>
    public static HashSet<string> ObbZoneCodes(SemanticTrafficPolicy policy, double x, double y, double yaw, double margin)
    {
        var codes = new HashSet<string>(StringComparer.Ordinal);
        var c = Math.Cos(yaw);
        var s = Math.Sin(yaw);
        var cx = x + policy.FootprintCenterOffset * c;
        var cy = y + policy.FootprintCenterOffset * s;
        var hl = policy.FootprintHalfLength + Math.Max(0, margin);
        var hw = policy.FootprintHalfWidth + Math.Max(0, margin);
        // Only the zones near the body can own one of its points (this runs for every sample of every plan).
        var near = ZonesNear(policy.TrafficZones, cx, cy, Math.Sqrt(hl * hl + hw * hw) + 0.001);
        if (near.IsEmpty)
        {
            return codes;
        }

        void At(double lx, double ly)
        {
            if (Traffic.TrafficZones.ZoneAt(near, cx + lx * c - ly * s, cy + lx * s + ly * c) is { } z)
            {
                codes.Add(z.Code);
            }
        }

        var nl = Math.Max(2, (int)Math.Ceiling(2 * hl / 0.02));
        var nw = Math.Max(2, (int)Math.Ceiling(2 * hw / 0.02));
        for (var k = 0; k <= nl; k++)
        {
            var lx = -hl + 2 * hl * k / nl;
            At(lx, -hw);
            At(lx, hw);
        }

        for (var k = 1; k < nw; k++)
        {
            var ly = -hw + 2 * hw * k / nw;
            At(-hl, ly);
            At(hl, ly);
        }

        for (var a = 1; a < 4; a++)
        {
            for (var b = 1; b < 4; b++)
            {
                At(-hl + 2 * hl * a / 4, -hw + 2 * hw * b / 4);
            }
        }

        return codes;
    }

    /// <summary>The zones whose bounding box reaches within <paramref name="radius"/> of (x, y), in the map's order.</summary>
    internal static ImmutableArray<TrafficZone> ZonesNear(ImmutableArray<TrafficZone> zones, double x, double y, double radius)
    {
        if (zones.IsDefaultOrEmpty)
        {
            return [];
        }

        var near = ImmutableArray.CreateBuilder<TrafficZone>();
        foreach (var zone in zones)
        {
            var (left, right, low, high) = (double.MaxValue, double.MinValue, double.MaxValue, double.MinValue);
            foreach (var (px, py) in zone.Ring)
            {
                (left, right) = (Math.Min(left, px), Math.Max(right, px));
                (low, high) = (Math.Min(low, py), Math.Max(high, py));
            }

            if (left <= x + radius && right >= x - radius && low <= y + radius && high >= y - radius)
            {
                near.Add(zone);
            }
        }

        return near.ToImmutable();
    }

    /// <summary>
    /// "Zones" model: the traffic zones a body of radius <paramref name="radius"/> at (x, y) touches (zone precedence
    /// applies: a slot drawn on a yard owns its area), from its centre and points on two circles.
    /// </summary>
    public static HashSet<string> BodyZoneCodes(SemanticTrafficPolicy policy, double x, double y, double radius)
    {
        var codes = new HashSet<string>(StringComparer.Ordinal);
        void At(double px, double py)
        {
            if (Traffic.TrafficZones.ZoneAt(policy.TrafficZones, px, py) is { } z)
            {
                codes.Add(z.Code);
            }
        }

        At(x, y);
        for (var k = 0; k < 64; k++)
        {
            var a = k * Math.PI / 32.0;
            At(x + radius * Math.Cos(a), y + radius * Math.Sin(a));
            if (k % 2 == 0)
            {
                At(x + radius / 2.0 * Math.Cos(a), y + radius / 2.0 * Math.Sin(a));
            }
        }

        return codes;
    }

    /// <summary>Cells whose centre is in one of <paramref name="codes"/> or in no traffic zone (inside the partition's box).</summary>
    private static void ZoneCells(SemanticTrafficPolicy policy, IReadOnlyCollection<string> codes, HashSet<string> into)
    {
        if (policy.TrafficZones.IsDefaultOrEmpty)
        {
            return;
        }

        var c = policy.EffectiveCellSize;
        var xs = policy.TrafficZones.SelectMany(z => z.Ring).Select(p => p.X).ToList();
        var ys = policy.TrafficZones.SelectMany(z => z.Ring).Select(p => p.Y).ToList();
        var ix0 = (int)Math.Floor((xs.Min() - 0.3) / c);
        var ix1 = (int)Math.Floor((xs.Max() + 0.3) / c);
        var iy0 = (int)Math.Floor((ys.Min() - 0.3) / c);
        var iy1 = (int)Math.Floor((ys.Max() + 0.3) / c);
        for (var ix = ix0; ix <= ix1; ix++)
        {
            for (var iy = iy0; iy <= iy1; iy++)
            {
                var z = Traffic.TrafficZones.ZoneAt(policy.TrafficZones, (ix + 0.5) * c, (iy + 0.5) * c);
                if (z is null || codes.Contains(z.Code))
                {
                    into.Add(CellId(ix, iy));
                }
            }
        }
    }

    /// <summary>Every path sample with what is reserved around it: the unit <see cref="CollectResources"/> adds up.</summary>
    public static List<(double X, double Y, HashSet<string> Resources)> SweptSamples(
        SemanticTrafficPolicy policy,
        ImmutableArray<SemanticPlanPose> poses,
        double horizon,
        bool narrow = false)
    {
        var samples = SamplePath(poses, policy.SampleStepMeters, horizon);
        var reachedEnd = samples.Count > 0
                         && samples[^1].X == poses[^1].X && samples[^1].Y == poses[^1].Y;
        var swept = new List<(double, double, HashSet<string>)>(samples.Count);
        var traveled = 0.0;
        for (var i = 0; i < samples.Count; i++)
        {
            var (x, y) = samples[i];
            if (i > 0)
            {
                traveled += Math.Sqrt(Math.Pow(x - samples[i - 1].X, 2) + Math.Pow(y - samples[i - 1].Y, 2));
            }

            // Narrow: no room to drift off the path beyond the start's (the robot gate's stop margin). Used only to pass
            // a robot that stands still (TrafficState.TryGrantSemantic): drifting there stops the robot, never hits.
            var tolerance = narrow ? ToleranceAt(policy, 0) : ToleranceAt(policy, traveled);
            var resources = new HashSet<string>(StringComparer.Ordinal);
            foreach (var z in policy.SingleOccupancyZones)
            {
                if (DiscHitsZone(x, y, policy.ZoneReserveRadiusMeters, z.Ring))
                {
                    resources.Add($"zone:{z.Code}");
                }
            }

            // Zone chain: the zone the path runs through is held as a whole (one robot per corridor, bay, yard), so
            // two robots never meet head-on in it. Its centre decides: the swept cells already keep the bodies apart,
            // and a body brushing the edge of a parked robot's slot must not take that slot.
            if (policy.UsesZoneChain && TrafficZones.ZoneAt(policy.TrafficZones, x, y) is { } traffic)
            {
                resources.Add(traffic.ResourceId);
            }

            if (policy.LaneHalfWidthMeters > 0 && StraightHeadingAt(policy, samples, i, poses, reachedEnd) is { } heading)
            {
                RectCells(
                    x, y, heading,
                    policy.FootprintHalfLength + tolerance + policy.SampleStepMeters / 2.0,
                    policy.LaneHalfWidthMeters,
                    policy.EffectiveCellSize, resources);
            }
            else
            {
                DiscCells(x, y, policy.FootprintRadiusMeters + tolerance + policy.SampleStepMeters / 2.0,
                    policy.EffectiveCellSize, resources);
            }

            swept.Add((x, y, resources));
        }

        return swept;
    }

    /// <summary>
    /// Path tolerance reserved where the plan starts: the robot stands there, on its own path, so it cannot have
    /// drifted yet. The robot gate's stop margin (0.05 m): at the start the grant still holds the body at any heading
    /// with that margin, which is what the gate checks.
    /// </summary>
    public const double StartToleranceMeters = 0.05;

    /// <summary>Metres of sideways room added per metre driven: drift off the path builds up slower than the distance.</summary>
    public const double ToleranceGrowthPerMeter = 0.5;

    /// <summary>
    /// Sideways room reserved around a sample <paramref name="traveled"/> metres along the plan: it grows with the
    /// distance from the start (a robot cannot drift further off its path than it has driven) up to the full path
    /// tolerance. With the full 0.15 m at the start, two robots parked 0.66 m apart (MAP-ONE-V019 EP-PARKING-A / -B) each
    /// reserved cells the other stood on, and neither could leave: lab 2026-11-23, R231126008 / R231126009.
    /// </summary>
    public static double ToleranceAt(SemanticTrafficPolicy policy, double traveled)
    {
        var full = Math.Max(0, policy.PathToleranceMeters);
        return Math.Min(full, StartToleranceMeters + ToleranceGrowthPerMeter * Math.Max(0, traveled));
    }

    private const double StraightWindowMeters = 0.25;

    /// <summary>
    /// Within this distance of the plan's goal (when the horizon reaches it) every sample takes the full disc: the robot
    /// docks there (run-in, align) and turns on the spot even when the path looks straight. Lane rectangles there made
    /// the robot gate refuse those spins (OUTSIDE_RESERVATION). Not at the start: the robot re-proposes its plan all
    /// the way along a lane, and a disc at every start would cover the opposite lane again. A start that has to turn
    /// already gets the disc (start yaw against the path heading).
    /// </summary>
    public const double EndDiscMeters = 0.45;
    private static readonly double StraightMaxTurnRad = 15.0 * Math.PI / 180.0;

    private static double AngleBetween(double a, double b) => Math.Abs(Math.Atan2(Math.Sin(a - b), Math.Cos(a - b)));

    /// <summary>
    /// The heading of the path at this sample, or null where the robot may turn on the spot and needs a disc: near a
    /// corner, at a start whose pose does not face along the path, at the goal when it has to turn to the final yaw.
    /// </summary>
    private static double? StraightHeadingAt(
        SemanticTrafficPolicy policy,
        List<(double X, double Y)> samples,
        int i,
        ImmutableArray<SemanticPlanPose> poses,
        bool reachedEnd)
    {
        var n = samples.Count;
        if (n < 2)
        {
            return null;
        }

        var (sx, sy) = samples[i];
        if (reachedEnd && Math.Sqrt(Math.Pow(sx - poses[^1].X, 2) + Math.Pow(sy - poses[^1].Y, 2)) <= EndDiscMeters)
        {
            return null;
        }

        var k = (int)Math.Ceiling(StraightWindowMeters / policy.SampleStepMeters);
        var before = samples[Math.Max(0, i - k)];
        var after = samples[Math.Min(n - 1, i + k)];
        var here = samples[i];
        double? incoming = i > 0 ? Math.Atan2(here.Y - before.Y, here.X - before.X) : null;
        double? outgoing = i < n - 1 ? Math.Atan2(after.Y - here.Y, after.X - here.X) : null;
        if (incoming is { } a && outgoing is { } b && AngleBetween(a, b) > StraightMaxTurnRad)
        {
            return null;
        }

        var heading = (outgoing ?? incoming)!.Value;
        if (i <= k && AngleBetween(poses[0].Yaw, heading) > StraightMaxTurnRad)
        {
            return null;
        }

        if (reachedEnd && i >= n - 1 - k && AngleBetween(poses[^1].Yaw, heading) > StraightMaxTurnRad)
        {
            return null;
        }

        return heading;
    }

    /// <summary>Every grid cell an oriented rectangle overlaps (separating axes: the grid's two and the rectangle's two).</summary>
    public static void RectCells(
        double x, double y, double heading, double halfLength, double halfWidth, double cellSize, HashSet<string> into)
    {
        var c = Math.Cos(heading);
        var s = Math.Sin(heading);
        var extentX = Math.Abs(c) * halfLength + Math.Abs(s) * halfWidth;
        var extentY = Math.Abs(s) * halfLength + Math.Abs(c) * halfWidth;
        var half = cellSize / 2.0;
        var cellAlong = half * (Math.Abs(c) + Math.Abs(s));
        for (var ix = (int)Math.Floor((x - extentX) / cellSize); ix <= (int)Math.Floor((x + extentX) / cellSize); ix++)
        {
            for (var iy = (int)Math.Floor((y - extentY) / cellSize); iy <= (int)Math.Floor((y + extentY) / cellSize); iy++)
            {
                var dx = (ix + 0.5) * cellSize - x;
                var dy = (iy + 0.5) * cellSize - y;
                if (Math.Abs(dx * c + dy * s) <= halfLength + cellAlong && Math.Abs(-dx * s + dy * c) <= halfWidth + cellAlong)
                {
                    into.Add(CellId(ix, iy));
                }
            }
        }
    }

    /// <summary>What a whole proposed path needs, beyond the grant horizon: where another robot must not stop and wait.</summary>
    public static HashSet<string> WholePathResources(SemanticTrafficPolicy policy, ImmutableArray<SemanticPlanPose> poses)
    {
        var resources = new HashSet<string>(StringComparer.Ordinal);
        if (!poses.IsDefaultOrEmpty)
        {
            foreach (var sample in SweptSamples(policy, poses, double.PositiveInfinity))
            {
                resources.UnionWith(sample.Resources);
            }
        }

        return resources;
    }

    /// <summary>
    /// Like <see cref="WholePathResources"/>, with the directions the path drives through each resource (unit vectors
    /// between consecutive samples). Used to tell a robot that follows another one on a lane from one that meets it.
    /// </summary>
    public static Dictionary<string, List<(double Ux, double Uy)>> WholePathHeadings(
        SemanticTrafficPolicy policy, ImmutableArray<SemanticPlanPose> poses)
    {
        var headings = new Dictionary<string, List<(double Ux, double Uy)>>(StringComparer.Ordinal);
        if (poses.IsDefaultOrEmpty)
        {
            return headings;
        }

        var samples = SweptSamples(policy, poses, double.PositiveInfinity);
        for (var i = 0; i < samples.Count; i++)
        {
            var dir = SampleDirection(samples, i);
            foreach (var rid in samples[i].Resources)
            {
                if (!headings.TryGetValue(rid, out var list))
                {
                    headings[rid] = list = [];
                }

                if (dir is { } d)
                {
                    list.Add(d);
                }
            }
        }

        return headings;
    }

    /// <summary>Unit direction of travel at sample <paramref name="i"/>, or null where the path does not move.</summary>
    public static (double Ux, double Uy)? SampleDirection(List<(double X, double Y, HashSet<string> Resources)> samples, int i)
    {
        var (a, b) = i + 1 < samples.Count ? (i, i + 1) : (i - 1, i);
        if (a < 0)
        {
            return null;
        }

        var dx = samples[b].X - samples[a].X;
        var dy = samples[b].Y - samples[a].Y;
        var len = Math.Sqrt(dx * dx + dy * dy);
        return len < 1e-6 ? null : (dx / len, dy / len);
    }

    /// <summary>
    /// A robot held at this sample may stop here: it ends up within the reserve radius of it, which must touch no
    /// NO_STOP zone and no single-occupancy zone it was not already in (waiting inside one would block it for nothing).
    /// </summary>
    public static bool MayWaitAt(
        SemanticTrafficPolicy policy, double x, double y, IReadOnlySet<string> zonesAtStart, double mouthClearance = 0)
    {
        var radius = policy.ReserveRadiusMeters;
        if (!policy.NoStopZones.IsDefaultOrEmpty && policy.NoStopZones.Any(z => DiscHitsZone(x, y, radius, z.Ring)))
        {
            return false;
        }

        // A zone it does not hold is kept this much further away: a robot that waits right at the mouth of a locked zone
        // stands in the way out of the robot inside it, which it waits for (sim V024: both waited for each other).
        var zoneRadius = policy.ZoneReserveRadiusMeters + Math.Max(0, mouthClearance);
        return policy.SingleOccupancyZones.IsDefaultOrEmpty
               || policy.SingleOccupancyZones.All(z =>
                   zonesAtStart.Contains($"zone:{z.Code}") || !DiscHitsZone(x, y, zoneRadius, z.Ring));
    }

    /// <summary>
    /// True when the body certainly overlaps a KEEP_OUT ring somewhere along the full proposed path, whatever its
    /// heading: the path centre comes within half the body width of the ring. This is the backstop, not the margin.
    /// The planner keeps its distance through the inflated planning mask (0.20 m since 2026-11-28, was 0.25 m);
    /// the gap between the two lets a localization offset of some centimetres through. Rejecting at the footprint
    /// radius would refuse every replan the moment the robot's own pose drifted past that mask edge, and strand it.
    /// </summary>
    public static bool PlanHitsKeepout(
        SemanticTrafficPolicy policy,
        ImmutableArray<SemanticPlanPose> poses)
    {
        if (poses.IsDefaultOrEmpty || policy.KeepoutZones.IsDefaultOrEmpty)
        {
            return false;
        }

        var radius = Math.Min(policy.FootprintHalfLength, policy.FootprintHalfWidth);
        var horizon = double.PositiveInfinity; // check whole plan, not just grant horizon
        foreach (var (x, y) in SamplePath(poses, policy.SampleStepMeters, horizon))
        {
            foreach (var z in policy.KeepoutZones)
            {
                if (DiscHitsZone(x, y, radius, z.Ring))
                {
                    return true;
                }
            }
        }

        return false;
    }

    /// <summary>
    /// The robot footprint (any heading, or <paramref name="standingYaw"/> for a robot that stands still: see
    /// <see cref="StandingCells"/>) grown by <paramref name="margin"/> no longer touches any of the resources.
    /// Unknown ids and station bays are never clear here (fail closed).
    /// </summary>
    public static bool IsPhysicallyClearOfResources(
        SemanticTrafficPolicy policy,
        double x, double y,
        IEnumerable<string> resourceIds,
        double margin,
        double? standingYaw = null)
    {
        var radius = policy.FootprintRadiusMeters + Math.Max(0, margin);
        HashSet<string>? under = null;
        foreach (var rid in resourceIds)
        {
            if (rid.StartsWith("zone:", StringComparison.Ordinal))
            {
                var code = rid["zone:".Length..];
                var rings = policy.SingleOccupancyZones.Where(z => z.Code == code).Select(z => z.Ring).ToList();
                if (!policy.TrafficZones.IsDefaultOrEmpty)
                {
                    rings.AddRange(policy.TrafficZones.Where(z => z.Code == code).Select(z => z.Ring));
                }

                if (rings.Count == 0 || rings.Any(ring => DiscHitsZone(x, y, radius, ring)))
                {
                    return false;
                }
            }
            else if (rid.StartsWith("cell:", StringComparison.Ordinal))
            {
                if (under is null)
                {
                    under = new HashSet<string>(StringComparer.Ordinal);
                    StandingCells(policy, x, y, standingYaw, margin, under);
                }

                if (under.Contains(rid))
                {
                    return false;
                }
            }
            else
            {
                return false;
            }
        }

        return true;
    }

    public static double PointToSegmentDistance(double px, double py, double ax, double ay, double bx, double by)
    {
        var vx = bx - ax;
        var vy = by - ay;
        var c2 = vx * vx + vy * vy;
        var t = c2 <= 0 ? 0 : Math.Clamp((vx * (px - ax) + vy * (py - ay)) / c2, 0, 1);
        var ex = px - (ax + t * vx);
        var ey = py - (ay + t * vy);
        return Math.Sqrt(ex * ex + ey * ey);
    }

    /// <summary>The map version a semantic bundle was exported from (<c>semantic_manifest.json</c> mapVersionId).</summary>
    public static Guid? TryReadManifestMapVersionId(string mapDir)
    {
        var manifestPath = Path.Combine(mapDir, "semantic_manifest.json");
        if (!File.Exists(manifestPath))
        {
            return null;
        }

        using var manifestDoc = JsonDocument.Parse(File.ReadAllText(manifestPath));
        return manifestDoc.RootElement.TryGetProperty("mapVersionId", out var idEl)
               && idEl.ValueKind == JsonValueKind.String
               && Guid.TryParse(idEl.GetString(), out var id)
            ? id
            : null;
    }

    public static SemanticTrafficPolicy? TryLoadFromDirectory(string mapDir, Guid mapVersionId, string mapVersionCode)
    {
        var manifestPath = Path.Combine(mapDir, "semantic_manifest.json");
        var singlePath = Path.Combine(mapDir, "single_occupancy.json");
        var noStopPath = Path.Combine(mapDir, "no_stop.json");
        if (!File.Exists(manifestPath))
        {
            return null;
        }

        using var manifestDoc = JsonDocument.Parse(File.ReadAllText(manifestPath));
        var fp = manifestDoc.RootElement.TryGetProperty("semanticMapFingerprint", out var fpEl)
            ? fpEl.GetString() ?? ""
            : "";

        var keepoutPath = Path.Combine(mapDir, "keepout.json");
        var zones = LoadZones(singlePath);
        var noStop = LoadZones(noStopPath);
        var keepout = LoadZones(keepoutPath);
        return new SemanticTrafficPolicy(
            fp,
            mapVersionId,
            mapVersionCode,
            CellSizeMeters: 0.5,
            HorizonMeters: 4.0,
            FootprintHalfLength: 0.18,
            FootprintHalfWidth: 0.15,
            zones,
            noStop,
            keepout,
            TrafficZones: Traffic.TrafficZones.Load(Path.Combine(mapDir, Traffic.TrafficZones.FileName)));
    }

    /// <summary>The traffic zone a robot standing at (x, y) holds in the zone-chain model, or null.</summary>
    public static string? StandingZoneResource(SemanticTrafficPolicy policy, double x, double y) =>
        policy.UsesZoneChain ? TrafficZones.ZoneAt(policy.TrafficZones, x, y)?.ResourceId : null;

    private static ImmutableArray<SemanticZonePoly> LoadZones(string path)
    {
        if (!File.Exists(path))
        {
            return [];
        }

        using var doc = JsonDocument.Parse(File.ReadAllText(path));
        if (!doc.RootElement.TryGetProperty("zones", out var arr) || arr.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var list = new List<SemanticZonePoly>();
        foreach (var z in arr.EnumerateArray())
        {
            var code = z.TryGetProperty("code", out var c) ? c.GetString() ?? "" : "";
            if (string.IsNullOrWhiteSpace(code))
            {
                continue;
            }

            if (!z.TryGetProperty("rings", out var rings) || rings.ValueKind != JsonValueKind.Array)
            {
                continue;
            }

            var queue = z.TryGetProperty("queueEndpointCode", out var q) && q.ValueKind == JsonValueKind.String
                        && !string.IsNullOrWhiteSpace(q.GetString())
                ? q.GetString()!.Trim()
                : null;

            foreach (var ringEl in rings.EnumerateArray())
            {
                var pts = new List<(double X, double Y)>();
                foreach (var p in ringEl.EnumerateArray())
                {
                    if (p.GetArrayLength() < 2)
                    {
                        continue;
                    }

                    pts.Add((p[0].GetDouble(), p[1].GetDouble()));
                }

                if (pts.Count >= 3)
                {
                    list.Add(new SemanticZonePoly(code, pts.ToImmutableArray(), queue));
                }
            }
        }

        return list.ToImmutableArray();
    }
}
