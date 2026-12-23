using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// A robot with work stuck behind a robot that has no drive out (audit 2026-12-15).
/// <para>
/// The other robot may have stopped for good: its Job is PAUSED (NAVIGATION_BLOCKED after its 3 automatic resumes, an
/// operator pause or STOP), it is offline, it reports a fault, it waits for people at a stop, or it is idle and could not
/// be sent away. The deadlock breaker then sends the robot with work round it (a retreat to a free queue / parking place,
/// then on by another way). Two gaps were left:
/// </para>
/// <list type="bullet">
/// <item>Where there is no other way (one corridor), the robot drove back behind it and was sent round again, every
/// cooldown, for as long as the other one stood there: back and forth across the floor for nothing.</item>
/// <item>Nobody was ever told: only a pair of robots that both have work was reported to a technician.</item>
/// </list>
/// <para>
/// Now each (robot with work, robot in its way) gets an episode that lasts as long as the robot in the way stays where it
/// is. The robot with work goes round it at most <see cref="MaxGoAroundsPerBlocker"/> times per episode, then waits; after
/// <see cref="BlockedBehindReportSeconds"/> a technician is told once (what the robot in the way is doing, and that a
/// manual rescue can drive one of them clear). The episode ends when the robot in the way moves.
/// </para>
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>How often a robot goes round the same robot that does not move, before it waits behind it instead.</summary>
    public const int MaxGoAroundsPerBlocker = 2;

    /// <summary>Stuck behind a robot with no drive this long (from the first look): a technician is told once.</summary>
    public const double BlockedBehindReportSeconds = 90;

    /// <summary>The robot in the way moved this far from where the episode saw it: the episode ends.</summary>
    public const double BlockedBehindMovedMeters = 0.30;

    /// <summary>An episode not looked at for this long (the robot drove off, its Job ended) is forgotten.</summary>
    public const double BlockedBehindForgetSeconds = 60;

    /// <summary>One robot with work stuck behind one robot with no drive.</summary>
    public sealed record BlockedBehindEpisode(
        DateTimeOffset Since, DateTimeOffset LastSeen, double? BlockerX, double? BlockerY, int GoArounds, bool Reported, bool StartedOver = false);

    private static readonly Dictionary<(Guid Working, Guid Blocker), BlockedBehindEpisode> BlockedBehind = [];

    /// <summary>
    /// The episode after one more look: a new one when there was none, the old one was not looked at for
    /// <see cref="BlockedBehindForgetSeconds"/>, or the robot in the way moved <see cref="BlockedBehindMovedMeters"/>.
    /// </summary>
    public static BlockedBehindEpisode NextBlockedBehind(BlockedBehindEpisode? current, double? blockerX, double? blockerY, DateTimeOffset now)
    {
        var moved = current is { BlockerX: double ox, BlockerY: double oy } && blockerX is double x && blockerY is double y
                    && Math.Sqrt(Math.Pow(x - ox, 2) + Math.Pow(y - oy, 2)) > BlockedBehindMovedMeters;
        if (current is null || moved || (now - current.LastSeen).TotalSeconds > BlockedBehindForgetSeconds)
        {
            return new BlockedBehindEpisode(now, now, blockerX, blockerY, 0, false);
        }

        return current with
        {
            LastSeen = now,
            BlockerX = current.BlockerX ?? blockerX,
            BlockerY = current.BlockerY ?? blockerY
        };
    }

    /// <summary>Notes one more look at the robot with work stuck behind the robot in its way.</summary>
    private static BlockedBehindEpisode NoteBlockedBehind(Guid workingId, Guid blockerId, double? blockerX, double? blockerY, DateTimeOffset now)
    {
        lock (DeadlockSince)
        {
            foreach (var old in BlockedBehind.Where(kv => (now - kv.Value.LastSeen).TotalSeconds > BlockedBehindForgetSeconds)
                         .Select(kv => kv.Key).ToList())
            {
                BlockedBehind.Remove(old);
            }

            var next = NextBlockedBehind(BlockedBehind.GetValueOrDefault((workingId, blockerId)), blockerX, blockerY, now);
            BlockedBehind[(workingId, blockerId)] = next;
            return next;
        }
    }

    private static void NoteGoAround(Guid workingId, Guid blockerId)
    {
        lock (DeadlockSince)
        {
            if (BlockedBehind.TryGetValue((workingId, blockerId), out var e))
            {
                BlockedBehind[(workingId, blockerId)] = e with { GoArounds = e.GoArounds + 1 };
            }
        }
    }

    /// <summary>
    /// The robot with work starts its MOVE over once per episode: the same look at the same two robots gives the same answer
    /// (prod 2026-12-23 12:58: seven times in 73 s, each one keeping the other ways out from being tried).
    /// </summary>
    private static void MarkStartedOver(Guid workingId, Guid blockerId)
    {
        lock (DeadlockSince)
        {
            if (BlockedBehind.TryGetValue((workingId, blockerId), out var e))
            {
                BlockedBehind[(workingId, blockerId)] = e with { StartedOver = true };
            }
        }
    }

    private static bool MarkBlockedBehindReported(Guid workingId, Guid blockerId)
    {
        lock (DeadlockSince)
        {
            if (!BlockedBehind.TryGetValue((workingId, blockerId), out var e) || e.Reported)
            {
                return false;
            }

            BlockedBehind[(workingId, blockerId)] = e with { Reported = true };
            return true;
        }
    }

    // ------------------------------------------------------------------ a pair that locks again and again

    /// <summary>
    /// A pair parted this many times (retreat, step back, forced retreat) within <see cref="DeadlockSwapWithinSeconds"/>
    /// is reported: each parting worked for a moment, then they locked again. Each parting also leaves the pair unseen
    /// for longer than the lock memory (8 s), so the "still locked after 45 s" report never came (audit 2026-12-15).
    /// </summary>
    public const int PartingsBeforeReport = 4;

    /// <summary>A pair reported for locking again and again is not reported again for this long.</summary>
    public const double PartingsReportAgainSeconds = 600;

    private static readonly Dictionary<(Guid, Guid), (int Count, DateTimeOffset Since)> PairPartings = [];
    private static readonly Dictionary<(Guid, Guid), DateTimeOffset> PairPartingsReported = [];

    /// <summary>Counts one parting of the pair; call inside <c>lock (DeadlockSince)</c>.</summary>
    private static void NotePairPartedLocked((Guid, Guid) pair, DateTimeOffset now) =>
        PairPartings[pair] = PairPartings.TryGetValue(pair, out var p) && (now - p.Since).TotalSeconds < DeadlockSwapWithinSeconds
            ? (p.Count + 1, p.Since)
            : (1, now);

    /// <summary>The pair was parted <see cref="PartingsBeforeReport"/> times lately and was not reported lately: report it now.</summary>
    private static bool PairKeepsLocking((Guid, Guid) pair, DateTimeOffset now, out int partings)
    {
        lock (DeadlockSince)
        {
            partings = PairPartings.TryGetValue(pair, out var p) && (now - p.Since).TotalSeconds < DeadlockSwapWithinSeconds ? p.Count : 0;
            if (partings < PartingsBeforeReport
                || (PairPartingsReported.TryGetValue(pair, out var at) && (now - at).TotalSeconds < PartingsReportAgainSeconds))
            {
                return false;
            }

            PairPartingsReported[pair] = now;
            return true;
        }
    }

    /// <summary>What the robot in the way is doing, in a few words for the technician.</summary>
    private async Task<string> BlockerStateAsync(Guid blockerId, CancellationToken cancellationToken)
    {
        var robot = await fleet.GetRobotAsync(blockerId, cancellationToken);
        if (robot is null)
        {
            return "is unknown to the fleet";
        }

        if (!robot.IsOnline)
        {
            return "is offline";
        }

        if (!string.IsNullOrEmpty(robot.ErrorCode))
        {
            return $"reports a fault ({robot.ErrorCode})";
        }

        if (robot.MotionHeld)
        {
            return "is held (STOP)";
        }

        var job = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.RobotId == blockerId && a.EndedAt == null)
            .OrderByDescending(a => a.StartedAt)
            .Select(a => new { a.Job.JobNo, a.Job.Status, a.Job.FailureCode })
            .FirstOrDefaultAsync(cancellationToken);
        return job switch
        {
            null => "is idle and could not be sent out of the way",
            { Status: JobStatus.PAUSED } => $"has its Job {job.JobNo} paused ({job.FailureCode ?? "no reason"})",
            { Status: JobStatus.RECOVERY_REQUIRED } => $"has its Job {job.JobNo} waiting for a payload recovery",
            _ => $"waits at a stop of its Job {job.JobNo} ({job.Status})"
        };
    }

    private static readonly Dictionary<string, DateTimeOffset> DeadlockLogged = [];

    /// <summary>The breaker looks twice a second: the same line for as long as two robots stand is written every 10 s.</summary>
    private static bool LogDeadlockNow(string line, DateTimeOffset now)
    {
        lock (DeadlockLogged)
        {
            if (DeadlockLogged.TryGetValue(line, out var last) && (now - last).TotalSeconds < 10)
            {
                return false;
            }

            if (DeadlockLogged.Count > 200)
            {
                DeadlockLogged.Clear();
            }

            DeadlockLogged[line] = now;
            return true;
        }
    }

    /// <summary>
    /// Two robots block each other and neither has a MOVE out: one waits to send its drive again, the other is only on its
    /// way to park. Nothing here can part them and the breaker went on without a word (prod 2026-12-20 16:12). After
    /// <see cref="BlockedBehindReportSeconds"/> a technician is told, once per episode.
    /// </summary>
    private async Task NoteNeitherDrivesAsync(Guid robotId, Guid partnerId, double? partnerX, double? partnerY, DateTimeOffset now,
        CancellationToken cancellationToken)
    {
        var episode = NoteBlockedBehind(robotId, partnerId, partnerX, partnerY, now);
        var age = (now - episode.Since).TotalSeconds;
        if (age < BlockedBehindReportSeconds || !MarkBlockedBehindReported(robotId, partnerId))
        {
            return;
        }

        var job = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => (a.RobotId == robotId || a.RobotId == partnerId) && a.EndedAt == null)
            .OrderByDescending(a => a.RobotId == robotId)
            .Select(a => new { a.JobId, a.Job.JobNo })
            .FirstOrDefaultAsync(cancellationToken);
        var a1 = await fleet.GetRobotAsync(robotId, cancellationToken);
        var b1 = await fleet.GetRobotAsync(partnerId, cancellationToken);
        var what = $"{a1?.Code} {await BlockerStateAsync(robotId, cancellationToken)}; {b1?.Code} {await BlockerStateAsync(partnerId, cancellationToken)}. "
                   + $"{a1?.Code} at ({a1?.PoseX:F2}, {a1?.PoseY:F2}), {b1?.Code} at ({b1?.PoseX:F2}, {b1?.PoseY:F2})";
        logger.LogError("Deadlock: robots {Robot} and {Other} block each other for {Seconds:F0} s and neither has a drive out: {What}",
            a1?.Code, b1?.Code, age, what);
        if (issueReporter is null || job is null)
        {
            return;
        }

        try
        {
            await issueReporter.ReportAsync(new SystemIssueDraft(
                $"blocked-pair:{robotId:N}:{partnerId:N}:{now:yyyyMMddHHmm}",
                job.JobId, job.JobNo, null, robotId, null,
                $"{a1?.Code} and {b1?.Code} have blocked each other for {age:F0} s and neither is driving. {what}. Start a manual rescue on "
                + "one of them (Robots > Manual drive > \"Manual rescue\") and drive it clear, then end the rescue.",
                High: true), cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Deadlock: the technician issue could not be opened");
        }
    }

    private async Task ReportBlockedBehindAsync(OpenMove working, Guid blockerId, double ageSeconds, int goArounds, CancellationToken cancellationToken)
    {
        var a = await fleet.GetRobotAsync(working.RobotId, cancellationToken);
        var b = await fleet.GetRobotAsync(blockerId, cancellationToken);
        var state = await BlockerStateAsync(blockerId, cancellationToken);
        var jobNo = await db.Jobs.AsNoTracking().Where(j => j.Id == working.JobId).Select(j => j.JobNo).FirstOrDefaultAsync(cancellationToken) ?? "";
        var aName = a?.Code ?? working.RobotId.ToString();
        var bName = b?.Code ?? blockerId.ToString();
        var where = $"{aName} at ({a?.PoseX:F2}, {a?.PoseY:F2}), {bName} at ({b?.PoseX:F2}, {b?.PoseY:F2})";
        logger.LogError("Deadlock: robot {Robot} (Job {JobNo}) stuck {Seconds:F0} s behind robot {Other}, which {State}; went round it {GoArounds} time(s): {Where}",
            aName, jobNo, ageSeconds, bName, state, goArounds, where);
        if (issueReporter is null)
        {
            return;
        }

        try
        {
            await issueReporter.ReportAsync(new SystemIssueDraft(
                $"blocked-behind:{working.RobotId:N}:{blockerId:N}:{DateTimeOffset.UtcNow:yyyyMMddHHmm}",
                working.JobId, jobNo, null, working.RobotId, null,
                $"{aName} has been unable to get past {bName} for {ageSeconds:F0} s: {bName} {state} and does not move "
                + $"(went round it {goArounds} time(s), there is no other way). {where}. Resume or end what holds {bName}, or start a "
                + "manual rescue on one of them (Robots > Manual drive > \"Manual rescue\": its Job holds, you drive it clear by hand, "
                + "then end the rescue and the Job drives on).",
                High: true), cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Deadlock: the technician issue could not be opened");
        }
    }
}
