using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// A robot with work and a robot without, nose to nose (prod 2026-12-23 13:00: RBT-001 on its way to the charger, RBT-002
/// sent out of the way, 0.44 m apart between EAST-N and QUEUE-B). Two robots with work were parted by a step back; here the
/// Host only sent one of them somewhere else, and Nav2 cannot turn or drive off that close to another robot
/// (OBSTACLE_IN_FOOTPRINT): both stood until somebody drove one of them by hand. Now the same way out is taken: the robot
/// without work backs straight out of the zone the other one waits for (STEP_BACK, checked by traffic and by its own LiDAR);
/// when it has no room to, the robot with work backs off.
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>Both this still before one is backed out: Nav2 may still be planning, or RobotCare sending the idle one off.</summary>
    public const double IdleStepBackStillSeconds = 6.0;

    /// <summary>The idle robot is not backed out again before this.</summary>
    public const double IdleStepBackAgainSeconds = 10.0;

    /// <summary>Backed out this often within <see cref="IdleStepBackMemorySeconds"/> without parting them: something else is tried.</summary>
    public const int MaxIdleStepBacks = 3;

    public const double IdleStepBackMemorySeconds = 120;

    /// <summary>After backing out it stays put this long, so that the robot with work drives past before it is sent on.</summary>
    public const double IdleStepBackHoldSeconds = 8;

    /// <summary>Cancelling its drive and backing out take this long at most; then it is given up.</summary>
    private const double IdleStepBackGiveUpSeconds = 45;

    /// <summary>An idle robot being backed out: its own drive is cancelled first, then STEP_BACK is sent.</summary>
    private sealed record IdleStepBack(Guid WorkingId, Services.EscapeManeuver Maneuver, DateTimeOffset Since, Guid? Command = null, DateTimeOffset? SentAt = null);

    private static readonly ConcurrentDictionary<Guid, IdleStepBack> IdleStepBacks = new();
    private static readonly ConcurrentDictionary<Guid, (int Count, DateTimeOffset Since, DateTimeOffset Last)> IdleStepBackPast = new();

    /// <summary>In the way this long: backed out also right after a new command (its own drive refused and sent again and again).</summary>
    public const double IdleInTheWaySeconds = 15.0;

    /// <summary>Whether an idle robot may be backed out now, by what was done lately. Pure.</summary>
    public static bool IdleStepBackDue(
        double workingStillSeconds, double idleStillSeconds, double secondsSinceItsLastCommand, double inTheWaySeconds,
        (int Count, DateTimeOffset Since, DateTimeOffset Last)? past, DateTimeOffset now) =>
        workingStillSeconds >= IdleStepBackStillSeconds && idleStillSeconds >= IdleStepBackStillSeconds
        // Sent off a moment ago after standing for long: it is about to drive, not stuck.
        && (secondsSinceItsLastCommand >= IdleStepBackStillSeconds || inTheWaySeconds >= IdleInTheWaySeconds)
        && (past is not { } p || (now - p.Since).TotalSeconds > IdleStepBackMemorySeconds
            || ((now - p.Last).TotalSeconds >= IdleStepBackAgainSeconds && p.Count < MaxIdleStepBacks));

    /// <summary>
    /// Backs the idle robot (or, when it has no way out, the robot with work) out of the lock. False: not close enough, not
    /// due, or neither has a safe way (the caller goes on with the other ways out).
    /// </summary>
    private async Task<bool> StepBackWithIdleAsync(
        Guid idleId, OpenMove working, DateTimeOffset now, double inTheWaySeconds, CancellationToken cancellationToken)
    {
        if (trafficOptions?.Value.ZonesOnlyRequested != true || segmentedTraffic is null)
        {
            return false;
        }

        (int, DateTimeOffset, DateTimeOffset)? past = IdleStepBackPast.TryGetValue(idleId, out var p) ? p : null;
        var last = await fleet.GetLatestCommandAsync(idleId, cancellationToken);
        var sinceCommand = last is null ? double.MaxValue : (now - last.IssuedAt).TotalSeconds;
        if (!IdleStepBackDue(StillForSeconds(working.RobotId, now), StillForSeconds(idleId, now), sinceCommand, inTheWaySeconds, past, now)
            || await fleet.GetRobotAsync(idleId, cancellationToken) is not { ErrorCode: null } idle)
        {
            return false;
        }

        var idleMove = new OpenMove(idleId, Guid.Empty, Guid.Empty, now, Cargo: false, Target: null);
        if (await EscapeChoiceAsync(idleMove, working, cancellationToken, freeWaitedZone: true) is not { } escape)
        {
            return false;
        }

        IdleStepBackPast[idleId] = past is { } old && (now - old.Item2).TotalSeconds <= IdleStepBackMemorySeconds
            ? (old.Item1 + 1, old.Item2, now)
            : (1, now, now);
        if (escape.Backer.RobotId == idleId)
        {
            IdleStepBacks[idleId] = new IdleStepBack(working.RobotId, escape.Maneuver, now);
            IdleRerouted[idleId] = (Guid.Empty, now.AddSeconds(IdleStepBackGiveUpSeconds));
            IdleRerouteSent.TryRemove(idleId, out _);
            logger.LogWarning("Deadlock: idle robot {Robot} stands too close to the robot with work {Working} for either to drive off: it backs out ({Why})",
                idle.Code, working.RobotId, escape.Maneuver.Why);
            await RecordTrafficDecisionAsync(idleId, "deadlock-idle-step-back",
                FormattableString.Invariant($"from={working.RobotId}:{escape.Maneuver.Why}"), cancellationToken);
            await AdvanceIdleStepBacksAsync(now, cancellationToken);
            return true;
        }

        // A payload-recovery drive never backs off.
        if (working.Recovery || !await StepBackAsync(working, idleId, Guid.Empty, cancellationToken, escape.Maneuver))
        {
            return false;
        }

        await segmentedTraffic.ReleaseUnenteredReservationAsync(idleId, StepBackHoldSeconds, "DEADLOCK_STEP_BACK", cancellationToken);
        lock (DeadlockSince)
        {
            LastRetreat[working.RobotId] = now;
        }

        return true;
    }

    /// <summary>Takes every idle robot being backed out one step on: its drive cancelled, STEP_BACK sent, STEP_BACK over.</summary>
    private async Task AdvanceIdleStepBacksAsync(DateTimeOffset now, CancellationToken cancellationToken)
    {
        foreach (var (idleId, state) in IdleStepBacks.ToArray())
        {
            void Over(double holdSeconds)
            {
                IdleStepBacks.TryRemove(idleId, out _);
                IdleRerouted[idleId] = (Guid.Empty, now.AddSeconds(holdSeconds));
            }

            if (InManualRescue(idleId) || (now - state.Since).TotalSeconds > IdleStepBackGiveUpSeconds
                || await fleet.GetRobotAsync(idleId, cancellationToken) is not { IsOnline: true, MotionHeld: false } idle)
            {
                Over(0);
                continue;
            }

            if (state.Command is { } sent)
            {
                var result = await fleet.GetCommandStatusAsync(sent, cancellationToken);
                if (result is { Status: "SENT" or "ACKED" or "RUNNING" }
                    && (now - (state.SentAt ?? now)).TotalSeconds < StepBackTimeoutSeconds)
                {
                    continue;
                }

                logger.LogInformation("Deadlock: STEP_BACK {Command} of idle robot {Robot} ended {Status} {Outcome}",
                    sent, idle.Code, result?.Status ?? "?", result?.Outcome ?? "-");
                Over(IdleStepBackHoldSeconds);
                continue;
            }

            // It got work meanwhile: that is no longer an idle robot in the way.
            if (await OpenMoveAsync(idleId, cancellationToken) is not null)
            {
                Over(0);
                continue;
            }

            // Its own drive (home, out of the way) has to end first: one motion command at a time.
            if (!(await fleet.YieldPositioningAsync(idleId, Guid.Empty, cancellationToken)).IsReady
                || await fleet.GetLatestCommandAsync(idleId, cancellationToken) is { Type: "NAVIGATE_TO_POSE", Status: "SENT" or "ACKED" or "RUNNING" })
            {
                continue;
            }

            var m = state.Maneuver;
            if (await fleet.StepBackAndTurnAsync(idleId, m.BackMeters, m.TurnRadians, "deadlock", cancellationToken, m.ThenBackMeters) is not { } command)
            {
                Over(0);
                continue;
            }

            IdleStepBacks[idleId] = state with { Command = command, SentAt = now };
            if (segmentedTraffic is not null)
            {
                // What the robot with work was granted but has not entered may lie behind the one backing out.
                await segmentedTraffic.ReleaseUnenteredReservationAsync(state.WorkingId, StepBackHoldSeconds, "DEADLOCK_STEP_BACK", cancellationToken);
            }
        }
    }
}
