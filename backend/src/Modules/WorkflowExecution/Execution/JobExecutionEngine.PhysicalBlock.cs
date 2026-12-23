using Microsoft.EntityFrameworkCore;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// "Zones" traffic, lab 2026-11-30: two robots granted the zones they stand in (a yard or bay both may use) drive up to
/// each other and stop nose to nose: Nav2 sees the other robot in its local costmap (fleet layer) and will not drive
/// into it, its global plan (map only) still goes straight through, and traffic sees no wait at all (both hold their
/// grant). Nothing broke that: the robots stood until a NAVIGATE timed out. Such a robot - granted, with a NAVIGATE out,
/// still for <see cref="PhysicalBlockSeconds"/>, another robot close in front of it - counts as deadlocked with that
/// robot, and the deadlock breaker parts them (STEP_BACK with the best side, or a retreat).
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>Granted and not moving this long, with another robot close in front: physically blocked.</summary>
    public const double PhysicalBlockSeconds = 6;

    /// <summary>
    /// Sooner when the case is plain (lab 2026-11-30, "decide faster"): both robots stand still and the other one is this
    /// close (centre to centre; the stand-off stops a robot about 0.3 m short of the other, 0.6-0.7 m centre to centre).
    /// </summary>
    public const double PhysicalBlockCloseSeconds = 2.0;

    /// <summary>Centre distance of the plain case, see <see cref="PhysicalBlockCloseSeconds"/>.</summary>
    public const double PhysicalBlockCloseMeters = 0.80;

    /// <summary>The other robot's centre within this distance of the blocked robot's centre ...</summary>
    public const double PhysicalBlockAheadMeters = 0.95;

    /// <summary>... and within this angle (degrees) of its heading.</summary>
    public const double PhysicalBlockAheadDegrees = 75;

    /// <summary>A robot that moved less than this since the last look stood still.</summary>
    private const double StillMeters = 0.03;

    /// <summary>
    /// In the far case the robot in front counts as the blocker only when it stayed put: it moved less than this (AMCL
    /// jitter included) in the last <see cref="PhysicalBlockSeconds"/>.
    /// Lab V032 2026-12-08 20:06: RBT-002 (to INBOUND) stopped while RBT-001 crossed in front of it to QUALITY-INSPECTION;
    /// RBT-001 had already passed and stood at QI, 0.79 m away at 46 degrees, when the breaker counted RBT-002 as blocked
    /// by it and sent it back to EP-QUEUE-A: about 30 s lost to a robot that was only passing by.
    /// </summary>
    public const double BlockerSettledMeters = 0.10;

    /// <summary>How long the poses of each robot are kept to see whether the robot in front is passing or staying.</summary>
    private const double PoseHistorySeconds = 10;

    /// <summary>
    /// A robot given a NAVIGATE needs this long to plan, get its way granted and start (prod: 1-2 s). Until then it does
    /// not stand "blocked": prod 2026-12-21 / 12-23, a robot waiting at EP-QUEUE-B was judged blocked by a robot 0.93 m
    /// away within the first second of its new NAVIGATE (the time it had stood there before counted), and was sent back to
    /// the place it stood on, three times.
    /// </summary>
    public const double MoveStartSeconds = 2.0;

    /// <summary>The heading changed by more than this (radians, about 6 degrees) since the last look: it is turning.</summary>
    public const double TurningRad = 0.10;

    /// <summary>
    /// A robot turning on the spot is not blocked, for this long at most (half a turn at 0.3 rad/s): one that goes on turning
    /// longer without leaving its place (Nav2 recovery spins in front of a robot) counts by its position again.
    /// </summary>
    public const double TurnExcuseSeconds = 12;

    /// <summary>
    /// How long a robot with its way granted has really been held up: standing still, neither turning on the spot (prod
    /// 2026-12-23 11:18: RBT-001 turned at 0.9 rad/s towards its goal, was judged blocked 4 s after its NAVIGATE, sent back,
    /// and the two robots then locked for 100 s) nor still starting its NAVIGATE.
    /// </summary>
    public static double HeldUpSeconds(double positionStill, double headingStill, double sinceCommand) =>
        Math.Max(0, Math.Min(
            positionStill >= TurnExcuseSeconds ? positionStill : Math.Min(positionStill, headingStill),
            sinceCommand - MoveStartSeconds));

    /// <summary>The heading each robot was last seen to turn to, and since when it keeps it.</summary>
    private static readonly Dictionary<Guid, (double Yaw, DateTimeOffset Since)> HeadingSince = [];

    /// <summary>The NAVIGATE each robot runs, and since when.</summary>
    private static readonly Dictionary<Guid, (Guid Command, DateTimeOffset Since)> CommandSince = [];

    /// <summary>Notes the heading and the command of each robot, once per look; call inside <c>lock (DeadlockSince)</c>.</summary>
    private static void NoteHeadingAndCommandLocked(RobotTrafficView r, DateTimeOffset now)
    {
        if (r.Yaw is double yaw
            && (!HeadingSince.TryGetValue(r.RobotId, out var h) || Math.Abs(Math.IEEERemainder(yaw - h.Yaw, 2 * Math.PI)) > TurningRad))
        {
            HeadingSince[r.RobotId] = (yaw, now);
        }

        if (r.ActiveCommandId is not Guid command)
        {
            CommandSince.Remove(r.RobotId);
        }
        else if (!CommandSince.TryGetValue(r.RobotId, out var c) || c.Command != command)
        {
            CommandSince[r.RobotId] = (command, now);
        }
    }

    /// <summary><see cref="HeldUpSeconds"/> of the robot now (no heading or command known: its position alone counts).</summary>
    private static double HeldUpFor(Guid robotId, DateTimeOffset now)
    {
        var still = StillForSeconds(robotId, now);
        lock (DeadlockSince)
        {
            return HeldUpSeconds(still,
                HeadingSince.TryGetValue(robotId, out var h) ? (now - h.Since).TotalSeconds : still,
                CommandSince.TryGetValue(robotId, out var c) ? (now - c.Since).TotalSeconds : still + MoveStartSeconds);
        }
    }

    /// <summary>How long the robot has kept its heading (long ago when no heading is known: its position alone counts).</summary>
    private static double HeadingStillFor(Guid robotId, DateTimeOffset now)
    {
        lock (DeadlockSince)
        {
            return HeadingSince.TryGetValue(robotId, out var h) ? (now - h.Since).TotalSeconds : double.MaxValue;
        }
    }

    /// <summary>Recent poses of each robot, one per breaker tick (about 1 Hz).</summary>
    private static readonly Dictionary<Guid, List<(DateTimeOffset T, double X, double Y)>> RecentPoses = [];

    /// <summary>
    /// How far the robot was, at most, from (x, y) during the last <paramref name="seconds"/>: 0 when it stood there
    /// (or nothing is known yet).
    /// </summary>
    public static double MovedWithin(
        IReadOnlyList<(DateTimeOffset T, double X, double Y)> history, DateTimeOffset now, double seconds, double x, double y) =>
        history.Where(p => (now - p.T).TotalSeconds <= seconds)
            .Select(p => Math.Sqrt(Math.Pow(p.X - x, 2) + Math.Pow(p.Y - y, 2)))
            .DefaultIfEmpty(0)
            .Max();

    /// <summary>
    /// The robot in front blocks the still robot. Close case (nose to nose, lab 2026-11-30, unchanged): both stood
    /// <see cref="PhysicalBlockCloseSeconds"/>. Far case: the robot stood <see cref="PhysicalBlockSeconds"/> and the other
    /// one stayed put all that time; a robot passing by or driving away does not block it.
    /// </summary>
    public static bool CountsAsPhysicalBlocker(
        double distance, double blockedStillSeconds, double frontStillSeconds, double frontMovedLastFarWindow) =>
        (distance <= PhysicalBlockCloseMeters && blockedStillSeconds >= PhysicalBlockCloseSeconds
                                              && frontStillSeconds >= PhysicalBlockCloseSeconds)
        || (blockedStillSeconds >= PhysicalBlockSeconds && frontMovedLastFarWindow < BlockerSettledMeters);

    /// <summary>Where each robot was last seen to move, and since when it stands there.</summary>
    private static readonly Dictionary<Guid, (double X, double Y, DateTimeOffset Since)> StillSince = [];

    /// <summary>
    /// Robots physically blocked by another robot in front (robot → that robot). Only in the "Zones" model; a robot
    /// waiting on traffic is handled by the wait-for checks instead.
    /// </summary>
    private async Task<Dictionary<Guid, Guid>> PhysicallyBlockedAsync(TrafficSnapshot snapshot, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var blocked = new Dictionary<Guid, Guid>();
        if (trafficOptions?.Value.ZonesOnlyRequested != true)
        {
            return blocked;
        }

        var still = new List<RobotTrafficView>();
        lock (DeadlockSince)
        {
            foreach (var r in snapshot.Robots)
            {
                NoteHeadingAndCommandLocked(r, now);
                if (r.X is not double x || r.Y is not double y)
                {
                    StillSince.Remove(r.RobotId);
                    RecentPoses.Remove(r.RobotId);
                    continue;
                }

                if (!RecentPoses.TryGetValue(r.RobotId, out var poses))
                {
                    RecentPoses[r.RobotId] = poses = [];
                }

                poses.Add((now, x, y));
                poses.RemoveAll(p => (now - p.T).TotalSeconds > PoseHistorySeconds);

                if (!StillSince.TryGetValue(r.RobotId, out var seen) || Math.Sqrt(Math.Pow(seen.X - x, 2) + Math.Pow(seen.Y - y, 2)) > StillMeters)
                {
                    StillSince[r.RobotId] = (x, y, now);
                    continue;
                }

                if ((now - seen.Since).TotalSeconds >= PhysicalBlockCloseSeconds
                    && r.Phase == TrafficRobotPhase.Authorized && r.WaitingReason == TrafficWaitingReason.None)
                {
                    still.Add(r);
                }
            }
        }

        foreach (var r in still)
        {
            var robot = await fleet.GetRobotAsync(r.RobotId, cancellationToken);
            if (robot is null || !robot.IsOnline || robot.MotionHeld || await OpenMoveAsync(r.RobotId, cancellationToken) is not { Retreating: false })
            {
                continue;
            }

            var front = snapshot.Robots
                .Where(o => o.RobotId != r.RobotId && o.X is double && o.Y is double)
                .Select(o => (o.RobotId, D: Math.Sqrt(Math.Pow(o.X!.Value - robot.PoseX, 2) + Math.Pow(o.Y!.Value - robot.PoseY, 2)),
                    Bearing: Math.Atan2(o.Y!.Value - robot.PoseY, o.X!.Value - robot.PoseX) - robot.PoseYaw,
                    Moved: FrontMoved(o.RobotId, o.X!.Value, o.Y!.Value, now)))
                .Where(o => o.D <= PhysicalBlockAheadMeters
                            && Math.Abs(Math.Atan2(Math.Sin(o.Bearing), Math.Cos(o.Bearing))) <= PhysicalBlockAheadDegrees * Math.PI / 180
                            // The plain case (both still, close) at once; otherwise the longer wait. Either way only a
                            // robot that stays put in front: one passing by or driving away is not what holds it.
                            && CountsAsPhysicalBlocker(o.D, HeldUpFor(r.RobotId, now), StillForSeconds(o.RobotId, now), o.Moved))
                .OrderBy(o => o.D)
                .Select(o => (Guid?)o.RobotId)
                .FirstOrDefault();
            if (front is { } other)
            {
                blocked[r.RobotId] = other;
            }
        }

        return blocked;
    }

    /// <summary>How far the robot moved from where it is now in the last <see cref="PhysicalBlockSeconds"/>.</summary>
    private static double FrontMoved(Guid robotId, double x, double y, DateTimeOffset now)
    {
        lock (DeadlockSince)
        {
            return RecentPoses.TryGetValue(robotId, out var poses) ? MovedWithin(poses, now, PhysicalBlockSeconds, x, y) : 0;
        }
    }

    /// <summary>How long the robot has stood where it is (0 when it was not seen still).</summary>
    internal static double StillForSeconds(Guid robotId, DateTimeOffset now)
    {
        lock (DeadlockSince)
        {
            return StillSince.TryGetValue(robotId, out var seen) ? (now - seen.Since).TotalSeconds : 0;
        }
    }

    /// <summary>
    /// An idle robot that may be sent out of the way: online, not held, no open Job assignment and no MOVE out (a robot
    /// parked after its work, not one a person holds or a failed robot of a payload recovery).
    /// </summary>
    private async Task<bool> IsFreeIdleRobotAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
        if (robot is null || !robot.IsOnline || robot.MotionHeld)
        {
            return false;
        }

        return !await db.JobRobotAssignments.AsNoTracking().AnyAsync(a => a.RobotId == robotId && a.EndedAt == null, cancellationToken)
               && !await db.JobRecoveryCases.AsNoTracking().AnyAsync(c => c.ResolvedAt == null && (c.FromRobotId == robotId || c.ToRobotId == robotId), cancellationToken);
    }
}
