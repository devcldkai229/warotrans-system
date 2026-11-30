using System.Globalization;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// Dispatch helpers shared by Start, the queue and payload recovery: what other waiting work holds robots, when each
/// robot last finished a Job, the way on the map to the pickup, robots named while busy (reservations), the pose check
/// of semantic traffic, and the outcome of every candidate in a stored decision.
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>What the dispatcher needs besides the robots: when each one last finished, and who is named for what.</summary>
    public sealed record DispatchContext(
        IReadOnlyDictionary<Guid, DateTimeOffset> LastJobEndedAt,
        IReadOnlyDictionary<Guid, string> HeldFor);

    /// <summary>
    /// When each robot ended its last Job, and the robots named for waiting work (queued Jobs, recoveries waiting for a
    /// named robot) other than <paramref name="exceptJobId"/>.
    /// </summary>
    public async Task<DispatchContext> DispatchContextAsync(Guid? exceptJobId, CancellationToken cancellationToken)
    {
        var ended = await db.JobRobotAssignments.AsNoTracking()
            .Where(a => a.EndedAt != null)
            .GroupBy(a => a.RobotId)
            .Select(g => new { RobotId = g.Key, At = g.Max(a => a.EndedAt!.Value) })
            .ToDictionaryAsync(x => x.RobotId, x => x.At, cancellationToken);

        var held = new Dictionary<Guid, string>();
        var reservedJobs = await db.Jobs.AsNoTracking()
            .Where(j => j.Status == JobStatus.QUEUED && j.ReservedRobotId != null && j.Id != exceptJobId)
            .OrderBy(j => j.ReservedAt)
            .Select(j => new { RobotId = j.ReservedRobotId!.Value, j.JobNo })
            .ToListAsync(cancellationToken);
        foreach (var r in reservedJobs) held.TryAdd(r.RobotId, r.JobNo);

        var reservedCases = await db.JobRecoveryCases.AsNoTracking()
            .Where(c => c.ResolvedAt == null && c.Status == JobRecoveryStatuses.Open && c.RescueMode == RescueModes.Robot
                        && c.RescueRobotId != null && c.JobId != exceptJobId)
            .Select(c => new { RobotId = c.RescueRobotId!.Value, c.Job.JobNo })
            .ToListAsync(cancellationToken);
        // A recovery comes first: it is the one shown when a robot is named for both.
        foreach (var r in reservedCases) held[r.RobotId] = r.JobNo;
        return new DispatchContext(ended, held);
    }

    /// <summary>The robots for the second trip of the open recovery of this Job, scored to its transfer point.</summary>
    public async Task<(IReadOnlyList<DispatchCandidate> Candidates, Guid? EndpointId)> EvaluateRescueAsync(Guid jobId, CancellationToken cancellationToken)
    {
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        return await EvaluateRescueAsync(job, recovery, null, cancellationToken);
    }

    /// <summary>The way on the map from every robot on it to (x, y); null when no bundle serves this map.</summary>
    public async Task<IReadOnlyDictionary<Guid, double?>?> MeasurePathsAsync(Guid mapVersionId, double x, double y, CancellationToken cancellationToken)
    {
        if (dispatchPaths?.BundleFor(mapVersionId) is null) return null;
        var robots = await fleet.GetRobotsOnMapAsync(mapVersionId, cancellationToken);
        return dispatchPaths.Measure(mapVersionId, x, y, robots.Select(r => (r.Id, r.PoseX, r.PoseY)));
    }

    // ------------------------------------------------------------------ robots named while busy

    /// <summary>
    /// A person named a robot that is only busy for now: the Job joins the queue and waits for exactly that robot. The
    /// dispatcher starts it once the robot is free (after the next trip of the request it is running, if any).
    /// </summary>
    private async Task ReserveRobotAsync(Job job, RobotSnapshot robot, Guid? actor, DispatchCandidate why, CancellationToken cancellationToken)
    {
        var now = DateTimeOffset.UtcNow;
        job.ReservedRobotId = robot.Id;
        job.ReservedBy = actor;
        job.ReservedAt = now;
        job.BlockingReason = $"waits_for_robot: {robot.Code} ({string.Join(", ", why.Reasons)})";
        if (job.Status == JobStatus.CREATED)
        {
            job.Status = JobStatus.QUEUED;
            job.QueuedAt = now;
            _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), null, null));
        }

        await SaveAndPublishAsync(cancellationToken);
        logger.LogInformation("Job {JobNo} waits for robot {Robot}, named by {Actor} ({Reasons})",
            job.JobNo, robot.Code, actor, string.Join(", ", why.Reasons));
    }

    private static void ClearReservation(Job job)
    {
        job.ReservedRobotId = null;
        job.ReservedBy = null;
        job.ReservedAt = null;
        job.BlockingReason = null;
    }

    /// <summary>A person takes the named robot back: the queued Job goes back to the system's choice.</summary>
    public async Task<Job> ReleaseReservationAsync(Guid jobId, CancellationToken cancellationToken = default)
    {
        var job = await LoadJobAsync(jobId, cancellationToken);
        if (job.Status != JobStatus.QUEUED || job.ReservedRobotId is null)
        {
            throw new ConflictException($"Job {job.JobNo} is not waiting for a named robot.", "job_not_reserved");
        }

        ClearReservation(job);
        await SaveAndPublishAsync(cancellationToken);
        return job;
    }

    /// <summary>
    /// A named robot that cannot take the work any more (not only busy: offline for a while, disabled, in maintenance,
    /// faulted, pose not confirmed, on another map) lets go of it: a Job goes back to the system's choice, a recovery
    /// waits for a person to choose again. Someone is told either way.
    /// </summary>
    public async Task<int> DropUnusableReservationsAsync(TimeSpan offlineGrace, CancellationToken cancellationToken = default)
    {
        var dropped = 0;
        var now = DateTimeOffset.UtcNow;
        var jobs = await db.Jobs
            .Where(j => j.Status == JobStatus.QUEUED && j.ReservedRobotId != null)
            .ToListAsync(cancellationToken);
        foreach (var job in jobs)
        {
            if (await UnusableReasonAsync(job.ReservedRobotId!.Value, job.MapVersionId, offlineGrace, now, cancellationToken) is not { } why)
                continue;
            var robotId = job.ReservedRobotId!.Value;
            var code = why.Code;
            ClearReservation(job);
            job.BlockingReason = $"reservation_dropped: {code} ({why.Reason})";
            _pendingEvents.Add(new DispatchReservationDropped(job.Id, job.JobNo, robotId, code, why.Reason, Recovery: false));
            dropped++;
        }

        var cases = await db.JobRecoveryCases.Include(c => c.Job)
            .Where(c => c.ResolvedAt == null && c.Status == JobRecoveryStatuses.Open && c.RescueMode == RescueModes.Robot && c.RescueRobotId != null)
            .ToListAsync(cancellationToken);
        foreach (var recovery in cases)
        {
            if (await UnusableReasonAsync(recovery.RescueRobotId!.Value, recovery.Job.MapVersionId, offlineGrace, now, cancellationToken) is not { } why)
                continue;
            var robotId = recovery.RescueRobotId!.Value;
            ClearRescueRequest(recovery);
            recovery.Version++;
            _pendingEvents.Add(new DispatchReservationDropped(recovery.JobId, recovery.Job.JobNo, robotId, why.Code, why.Reason, Recovery: true));
            dropped++;
        }

        if (dropped > 0) await SaveAndPublishAsync(cancellationToken);
        return dropped;
    }

    /// <summary>Why a named robot cannot take its work any more; null while it is only busy (or fine).</summary>
    private async Task<(string Code, string Reason)?> UnusableReasonAsync(
        Guid robotId, Guid mapVersionId, TimeSpan offlineGrace, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var robot = await fleet.GetRobotAsync(robotId, cancellationToken);
        if (robot is null) return ("?", "robot_not_found");
        if (!robot.IsEnabled) return (robot.Code, DispatchReasons.Disabled);
        if (robot.Status == WaroTrans.Fleet.Enums.RobotStatus.MAINTENANCE) return (robot.Code, DispatchReasons.InMaintenance);
        if (robot.CurrentMapVersionId != mapVersionId) return (robot.Code, DispatchReasons.MapMismatch);
        if (!robot.IsOnline && (robot.LastTelemetryAt is not { } seen || now - seen > offlineGrace)) return (robot.Code, DispatchReasons.Offline);

        // Faulted or pose not confirmed: as dispatch sees it.
        var candidate = (await fleet.EvaluateDispatchAsync(new DispatchQuery(mapVersionId, null, null, new HashSet<Guid>()), cancellationToken))
            .FirstOrDefault(c => c.RobotId == robotId);
        var hard = candidate?.Reasons.FirstOrDefault(r => r is DispatchReasons.Faulted or DispatchReasons.LocalizationUnverified
            or DispatchReasons.ReportedMapMismatch);
        return hard is null ? null : (robot.Code, hard);
    }

    private static void ClearRescueRequest(JobRecoveryCase recovery)
    {
        recovery.RescueMode = null;
        recovery.RescueRobotId = null;
        recovery.RescueEndpointId = null;
        recovery.RescueRequestedBy = null;
        recovery.RescueRequestedAt = null;
    }

    // ------------------------------------------------------------------ reassign a paused Job

    /// <summary>The robot a Job was taken from by a reassign: the system does not choose it for that Job again.</summary>
    public const string ReassignedFromKey = "reassignedFromRobotId";

    /// <summary>Why a paused Job cannot go to another robot now (its state aside); null when it can.</summary>
    public async Task<string?> ReassignDenialAsync(Job job, CancellationToken cancellationToken)
    {
        if (job.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD)) return "payload_recovery_required";
        if (await db.JobRecoveryCases.AnyAsync(c => c.JobId == job.Id && c.ResolvedAt == null, cancellationToken)) return "recovery_open";
        return null;
    }

    /// <summary>
    /// A paused Job with nothing on board goes to another robot. It goes back to the queue (open steps start again,
    /// confirmations kept, the old robot lets go and is not chosen for it again); then the system chooses (no
    /// <paramref name="robotId"/>), or the named robot takes it (a busy one is waited for).
    /// </summary>
    public async Task<Job> ReassignAsync(
        Guid jobId, Guid? robotId, Guid? actor, CancellationToken cancellationToken = default, bool isAdministrator = false)
    {
        await DispatchGate.WaitAsync(cancellationToken);
        Job job;
        try
        {
            job = await LoadJobAsync(jobId, cancellationToken);
            if (JobActionPolicy.StateReason(JobActionPolicy.Reassign, job.Status) is { } notReassignable)
                throw new ConflictException($"Job {job.JobNo} is {job.Status}: only a paused Job goes to another robot.", notReassignable);
            if (JobActionPolicy.RobotFaultReason(job, isAdministrator) is { } faultDenial)
                throw new AppException(
                    $"Job {job.JobNo} stopped because its robot failed: only an Administrator can give it to another robot.", 403, faultDenial);
            if (await ReassignDenialAsync(job, cancellationToken) is { } denial)
                throw new ConflictException(denial == "payload_recovery_required"
                    ? $"Job {job.JobNo} has cargo on its robot: take it over with a payload recovery."
                    : $"Job {job.JobNo} has an open payload recovery: finish it first.", denial);

            var previous = AssignedRobot(job);
            if (robotId is { } named)
            {
                if (named == previous)
                    throw new DomainValidationException("That is the robot the Job has now: resume it instead.", "reassign_same_robot");

                // Refuse a robot that cannot take it (only busy for now is fine: the Job will wait for it).
                var candidate = (await EvaluateDispatchAsync(job, await RobotsBusyWithOtherJobsAsync(job.Id, cancellationToken), cancellationToken))
                    .FirstOrDefault(c => c.RobotId == named)
                    ?? throw new NotFoundException($"Robot '{named}' is not on the Job's map.", "robot_not_found");
                if (!candidate.Eligible && !candidate.Reasons.All(DispatchReasons.IsWaitable))
                    throw new ConflictException($"Robot {candidate.RobotCode} cannot take this Job ({string.Join(", ", candidate.Reasons)}).",
                        candidate.Reasons.First());
            }

            // The Job's own STOP pause held the old robot: it lets go of it with the Job.
            if (previous is { } old && job.FailureCode == OperatorPausedCode
                && await fleet.GetRobotAsync(old, cancellationToken) is { IsOnline: true, MotionHeld: true })
            {
                await fleet.ResumeRobotAsync(old, CancellationToken.None);
            }

            var oldCode = previous is { } p ? (await fleet.GetRobotAsync(p, cancellationToken))?.Code : null;
            await RequeueJobAsync(job, $"reassigned: taken from {oldCode ?? "its robot"} by a person; waiting for "
                + (robotId is null ? "the system to choose a robot." : "the named robot."), previous, cancellationToken);
            logger.LogInformation("Job {JobNo}: reassigned from {Robot} by {Actor} to {Target}", job.JobNo, oldCode, actor,
                robotId?.ToString() ?? "the system's choice");
        }
        finally
        {
            DispatchGate.Release();
        }

        // Named: started now, or waited for while busy; otherwise the dispatcher chooses within seconds.
        if (robotId is { } target)
            await StartAsync(jobId, target, cancellationToken, new DispatchOverride(actor, null));
        return await LoadJobAsync(jobId, cancellationToken);
    }

    // ------------------------------------------------------------------ semantic traffic: confirmed pose

    /// <summary>
    /// Semantic traffic hands out floor by the reported pose. After a Host or robot restart the pose is confirmed first
    /// (home, its own scan, or a person). Exception: a robot-care Job driving the robot to its own home, which is how it
    /// gets there.
    /// </summary>
    private async Task EnsureLocalizationConfirmedAsync(
        DispatchCandidate? candidate, RobotSnapshot robot, Job job, bool robotCare, CancellationToken cancellationToken)
    {
        var reason = candidate?.Reasons.FirstOrDefault(r => r is DispatchReasons.LocalizationVerifying or DispatchReasons.LocalizationUnverified);
        if (reason is null) return;
        if (robotCare && await DrivesToItsHomeAsync(robot, job, cancellationToken)) return;
        throw new ConflictException(
            reason == DispatchReasons.LocalizationVerifying
                ? $"Robot {robot.Code} is confirming its pose (after a restart); it can take work in a few seconds."
                : $"Robot {robot.Code}: its pose could not be confirmed after a restart. Localize it on the map first.",
            reason);
    }

    private async Task<bool> DrivesToItsHomeAsync(RobotSnapshot robot, Job job, CancellationToken cancellationToken)
    {
        if (trafficOptions?.Value.RobotHomeEndpoints.TryGetValue(robot.Code, out var homeCode) != true
            || !job.ContextValues.TryGetValue("parkEndpointId", out var park) || park.ValueKind != System.Text.Json.JsonValueKind.String
            || !Guid.TryParse(park.GetString(), out var parkId))
        {
            return false;
        }

        var home = await navigation.GetEndpointPoseByCodeAsync(job.MapVersionId, homeCode!, cancellationToken);
        return home?.Id == parkId;
    }

    // ------------------------------------------------------------------ stored decisions

    private static DispatchExplanation OperatorExplanation(Guid? actor, string code, DateTimeOffset? at = null) =>
        new(code, new Dictionary<string, string>
        {
            ["actor"] = actor?.ToString() ?? "",
            ["at"] = (at ?? DateTimeOffset.UtcNow).ToString("O", CultureInfo.InvariantCulture)
        });

    /// <summary>Every candidate with what became of it, for a decision chosen outside the dispatcher (Start, a named robot).</summary>
    private static IReadOnlyList<DispatchCandidate> WithOutcomes(
        IReadOnlyList<DispatchCandidate> candidates, Guid? selected, (Guid RobotId, string Code)? refused = null) =>
        candidates.Select(c => c with
            {
                Outcome = c.RobotId == selected ? DispatchOutcomes.Selected
                    : refused is { } r && r.RobotId == c.RobotId ? DispatchOutcomes.RefusedAtStart
                    : !c.Eligible ? (c.Reasons.Contains(DispatchReasons.ReservedForOther) ? DispatchOutcomes.HeldFor : DispatchOutcomes.Ineligible)
                    : DispatchOutcomes.NotChosen,
                OutcomeDetail = refused is { } rr && rr.RobotId == c.RobotId ? rr.Code : null
            })
            .ToList();
}
