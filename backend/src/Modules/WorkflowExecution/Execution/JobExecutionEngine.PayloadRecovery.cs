using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Navigation.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>One item of a technical recovery checklist (motor, localization, safety sensors, STOP, payload, battery …).</summary>
public sealed record RecoveryChecklistItem(string Item, bool Ok, string? Note = null);

/// <summary>What staff do with cargo taken off a failed robot by hand.</summary>
public static class RecoveryDispositions
{
    public const string ReturnToStorage = "RETURN_TO_STORAGE";
    public const string QuarantineCargo = "QUARANTINE_CARGO";
}

/// <summary>A place a robot may be sent to in a recovery, ranked: free first, then by path length from the cargo.</summary>
/// <param name="PathMeters">Length of the way on the map (A* over the costmap); null when no map bundle is configured.</param>
/// <param name="Unsuitable">Why it cannot be chosen now (taken, the failed robot stands there …); null when it can.</param>
public sealed record RecoveryEndpointCandidate(
    Guid EndpointId, string Code, string Name, string EndpointType, double DistanceMeters, double? PathMeters, string? Unsuitable);

/// <summary>
/// Payload recovery, one flow only (lab 2026-11-29): the robot failed for good with cargo on board and cannot drive.
/// 1. Someone asks for a recovery (the Job is PAUSED with cargo on board).
/// 2. A technician confirms the robot cannot move (MANUAL_RECOVERY_REQUIRED): it is held (STOP).
/// 3. Staff scan every container off it (they hold the cargo).
/// 4. Staff carry the robot to a free parking place they picked: it sets its pose there (LOCALIZE), so traffic sees its body
///    there and a robot that waited behind it drives on.
/// 5. A second robot is sent to the recovery (queue) point; 6. staff scan every container onto it and confirm;
/// 7. the Job is resumed on the second robot and delivers. Every drive goes through traffic like any MOVE.
/// </summary>
public sealed partial class JobExecutionEngine
{
    /// <summary>A task added for a recovery MOVE (the failed robot to its recovery point, or the second robot to the cargo).</summary>
    private static bool IsRecoveryTask(JobTask task) =>
        task.ContextValues.TryGetValue("executionScope", out var scope)
        && scope.ValueKind == JsonValueKind.String && scope.GetString() == "RECOVERY";

    /// <summary>False = the earlier flow: a second robot may be sent before any assessment (Recovery:RequireSourceSecured).</summary>
    public bool RecoveryRequiresSourceSecured => recoveryOptions?.Value.RequireSourceSecured ?? true;

    /// <summary>The failed robot when the case opens: a hint for finding it, never proof of where it stands now.</summary>
    private async Task RecordFaultSnapshotAsync(JobRecoveryCase recovery, Guid? robotId, CancellationToken cancellationToken)
    {
        recovery.Phase = RecoveryPhases.AssessmentRequired;
        if (robotId is not { } id)
            return;
        try
        {
            if (await fleet.GetRobotAsync(id, cancellationToken) is not { } robot)
                return;
            recovery.LastPoseX = robot.PoseX;
            recovery.LastPoseY = robot.PoseY;
            recovery.LastPoseYaw = robot.PoseYaw;
            recovery.LastPoseAt = robot.LastTelemetryAt;
            recovery.FaultMapVersionId = robot.CurrentMapVersionId;
            recovery.FaultRobotOnline = robot.IsOnline;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The case opens anyway: the cargo matters more than the snapshot.
            logger.LogWarning(ex, "Recovery {CaseId}: robot {RobotId} snapshot not read", recovery.Id, id);
        }
    }

    // ------------------------------------------------------------------ request

    /// <summary>
    /// "Request Payload Recovery": a PAUSED Job with cargo on board becomes RECOVERY_REQUIRED with an open case. Asking
    /// again answers with the case already open (Help pressed twice opens one case).
    /// </summary>
    public async Task<JobRecoveryCase> RequestRecoveryAsync(Guid jobId, string? reason, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var job = await LoadJobAsync(jobId, cancellationToken);
        var open = await db.JobRecoveryCases.FirstOrDefaultAsync(c => c.JobId == jobId && c.ResolvedAt == null, cancellationToken);
        if (job.Status == JobStatus.RECOVERY_REQUIRED && open is not null)
            return open;
        if (job.Status != JobStatus.PAUSED)
            throw new ConflictException($"Job {job.JobNo} is {job.Status}. Recovery is asked for a paused Job with cargo on board.",
                "recovery_request_not_paused");
        if (!job.JobContainers.Any(c => c.Status == JobContainerStatus.ONBOARD))
            throw new ConflictException($"Job {job.JobNo} has nothing on board: resume it or give it to another robot.", "recovery_no_cargo");

        var text = string.IsNullOrWhiteSpace(reason) ? "Payload recovery requested." : reason.Trim();
        if (text.Length > 500) text = text[..500];
        // What stopped the robot (ROBOT_DRIVE_FAULT …) stays the case's fault code; "recovery_requested" only when a person
        // stopped it or nothing is known (the case showed "recovery_requested" for a broken drive, 2026-12-04).
        var robotFault = JobActionPolicy.StoppedByRobotFault(job) ? job.FailureCode : null;
        await OpenRecoveryAsync(job, "recovery_requested", text, DateTimeOffset.UtcNow, cancellationToken, transaction, robotFault);
        return await db.JobRecoveryCases.SingleAsync(c => c.JobId == jobId && c.ResolvedAt == null, cancellationToken);
    }

    // ------------------------------------------------------------------ technician: assess, locate, evacuate, secure

    /// <summary>
    /// The technician confirms the failed robot cannot move by itself (MANUAL_RECOVERY_REQUIRED, the only verdict): it is
    /// held (STOP) from now on so nothing moves while people take the cargo off and carry it away.
    /// </summary>
    public async Task<JobRecoveryCase> AssessRecoveryAsync(
        Guid jobId, RecoveryCaseAccess access, string? result, IReadOnlyList<RecoveryChecklistItem> checklist, string? note,
        CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        EnsureTechnicianInCharge(recovery, access);
        if (recovery.Status != JobRecoveryStatuses.Open)
            throw new ConflictException("A robot is already on its way for this cargo; call it back to assess again.", "recovery_target_assigned");

        var verdict = string.IsNullOrWhiteSpace(result) ? RecoveryAssessmentResults.ManualRecoveryRequired : result.Trim().ToUpperInvariant();
        if (!RecoveryAssessmentResults.All.Contains(verdict))
            throw new DomainValidationException(
                "Payload recovery handles one case only: the robot cannot move (MANUAL_RECOVERY_REQUIRED).", "recovery_assessment_invalid");
        var items = (checklist ?? []).Where(i => !string.IsNullOrWhiteSpace(i.Item)).Take(30)
            .Select(i => new RecoveryChecklistItem(i.Item.Trim()[..Math.Min(i.Item.Trim().Length, 120)], i.Ok,
                string.IsNullOrWhiteSpace(i.Note) ? null : i.Note.Trim()[..Math.Min(i.Note.Trim().Length, 300)]))
            .ToList();

        var now = DateTimeOffset.UtcNow;
        recovery.AssessmentResult = verdict;
        recovery.AssessedBy = access.Actor;
        recovery.AssessedAt = now;
        recovery.AssessmentChecklistJson = JsonSerializer.Serialize(items, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        recovery.AssessmentNote = string.IsNullOrWhiteSpace(note) ? null : note.Trim()[..Math.Min(note.Trim().Length, 1000)];
        recovery.RecoveryMode = RecoveryModes.Manual;
        if (recovery.SourceSecuredAt is null)
            recovery.Phase = RecoveryPhases.Assessed;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.Assessed, access,
            verdict + (items.Count(i => !i.Ok) is var broken and > 0 ? $": {broken} part(s) not OK" : ""));
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogInformation("Job {JobNo}: recovery assessed {Result} by {Actor}", job.JobNo, verdict, access.Actor);

        // Held from now: people work at the robot.
        var robot = recovery.FromRobotId is { } id ? await fleet.GetRobotAsync(id, cancellationToken) : null;
        if (robot is { IsOnline: true, MotionHeld: false })
            await fleet.StopRobotAsync(robot.Id, "STOP", $"Payload recovery of {job.JobNo}: the robot cannot move", CancellationToken.None);
        if (robot is not null)
            await WithdrawTrafficAsync(robot.Id, $"recovery_assessed:{job.JobNo}");
        return recovery;
    }

    /// <summary>
    /// The failed robot will not drive: it leaves every traffic queue (what it stands on stays held), so the robots that
    /// queued behind it are served (lab V030 2026-11-30: RBT-001 waited for ever behind the failed RBT-002).
    /// </summary>
    private async Task WithdrawTrafficAsync(Guid robotId, string reason)
    {
        if (segmentedTraffic is null) return;
        try
        {
            await segmentedTraffic.WithdrawRequestsAsync(robotId, reason, CancellationToken.None);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Traffic requests of robot {RobotId} not withdrawn ({Reason})", robotId, reason);
        }
    }

    /// <summary>A technician found the failed robot: at this endpoint, or at this point. The last pose was only a hint.</summary>
    public async Task<JobRecoveryCase> VerifyRecoveryLocationAsync(
        Guid jobId, RecoveryCaseAccess access, Guid? endpointId, double? x, double? y, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryVersion(recovery, access);
        EnsureTechnicianInCharge(recovery, access);
        if (endpointId is { } id)
        {
            var pose = await navigation.GetEndpointPoseAsync(id, cancellationToken);
            if (pose is null || pose.MapVersionId != job.MapVersionId)
                throw new DomainValidationException("That endpoint is not on this Job's map.", "recovery_endpoint_invalid");
            (x, y) = (pose.X, pose.Y);
        }

        if (x is null || y is null || !double.IsFinite(x.Value) || !double.IsFinite(y.Value))
            throw new DomainValidationException("Say where the robot stands: an endpoint or a point.", "recovery_location_required");

        recovery.LocationVerified = true;
        recovery.VerifiedX = x;
        recovery.VerifiedY = y;
        recovery.LocationVerifiedBy = access.Actor;
        recovery.LocationVerifiedAt = DateTimeOffset.UtcNow;
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.LocationVerified, access, $"({x:0.00}, {y:0.00})");
        await SaveAndPublishAsync(cancellationToken, transaction);
        return recovery;
    }

    /// <summary>
    /// The robot side is the technician's in charge (any technician of the robot while nobody is named); the first one to
    /// act becomes the one in charge.
    /// </summary>
    private static void EnsureTechnicianInCharge(JobRecoveryCase recovery, RecoveryCaseAccess access)
    {
        if (recovery.TechnicianId is { } named && named != access.Actor)
            throw new ConflictException("Another technician is in charge of this robot's recovery.", "recovery_technician_other");
        if (access.Role == WaroTrans.BuildingBlocks.Authorization.AppRoles.Technician)
            recovery.TechnicianId ??= access.Actor;
    }

    /// <summary>
    /// Staff took the cargo off the failed robot and carried the robot to a free parking place they picked. The robot sets
    /// its pose there (LOCALIZE), so traffic sees its body at the new place and stops holding the way it blocked: a robot
    /// that waited behind it drives on. It stays held (STOP). The second robot may be sent from now on. Pressed again for
    /// the same place it changes nothing (no second LOCALIZE); a robot that is offline only gets its place recorded.
    /// </summary>
    public async Task<JobRecoveryCase> CarryRecoverySourceAsync(
        Guid jobId, RecoveryCaseAccess access, Guid endpointId, string? note, CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        if (recovery.SourceSecuredAt is not null && recovery.SourceEndpointId == endpointId)
            return recovery; // pressed twice (lab 2026-11-29: the robot localized twice)
        EnsureRecoveryVersion(recovery, access);
        EnsureTechnicianInCharge(recovery, access);
        if (recovery.AssessmentResult is null)
            throw new ConflictException("A technician has to confirm the robot cannot move first.", "recovery_assessment_required");
        if (recovery.Status != JobRecoveryStatuses.Open)
            throw new ConflictException("The second robot is already on its way: call it back before moving the failed robot again.",
                "recovery_target_assigned");

        var robotId = recovery.FromRobotId ?? throw new ConflictException("This Job had no robot.", "recovery_no_robot");
        var robot = await fleet.GetRobotAsync(robotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        if (!await HoldingStillAsync(robot, cancellationToken))
            throw new ConflictException($"Robot {robot.Code} is not holding still. Stop it before carrying it.", "robot_not_stopped");

        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        var stillOn = custody.Count(c => c.Value.Type == CustodyTypes.Robot && c.Value.Id == robotId);
        if (stillOn > 0)
            throw new ConflictException($"{stillOn} container(s) are still on robot {robot.Code}: take them off (scan) before carrying it.",
                "recovery_cargo_still_on_robot");

        var candidates = await RecoveryEndpointCandidatesAsync(job, recovery, forSource: true, cancellationToken);
        var chosen = candidates.FirstOrDefault(c => c.EndpointId == endpointId)
            ?? throw new DomainValidationException("That endpoint is not a parking / recovery point of this map.", "not_a_recovery_point");
        if (chosen.Unsuitable is { } why && why is not ("robot_standing_there" or "failed_robot_there" or "no_path"))
            throw new ConflictException($"{chosen.Code} cannot be used now ({why}).", "recovery_point_unsuitable");
        if (chosen.Unsuitable == "robot_standing_there")
        {
            // Some robot stands there: only the failed robot itself may (it was put there already).
            var pose = await navigation.GetEndpointPoseAsync(endpointId, cancellationToken);
            if (pose is null || Dist(robot.PoseX, robot.PoseY, pose.X, pose.Y) > 0.30)
                throw new ConflictException($"Another robot stands on {chosen.Code}.", "recovery_point_unsuitable");
        }

        Guid? command = null;
        if (robot.IsOnline)
        {
            command = await LocalizeAfterStopAsync(robotId, endpointId)
                ?? throw new ConflictException($"Robot {robot.Code} could not set its place at {chosen.Code}; try again.", "recovery_localize_failed");
            // The robot must take the new place: a refused LOCALIZE left its body (and the traffic it holds) where it broke
            // down, in the middle of the lane, while the case went on as if it stood at the parking point (home sim
            // 2026-12-04: LOCALIZE REJECTED UNSUPPORTED_COMMAND, the case still SOURCE_SECURED).
            if (await LocalizeRefusedAsync(command.Value, cancellationToken) is { } refused)
                throw new ConflictException(
                    $"Robot {robot.Code} refused to set its place at {chosen.Code} ({refused}). Check it is stopped and try again.",
                    "recovery_localize_refused");
        }

        var now = DateTimeOffset.UtcNow;
        var endpointPose = await navigation.GetEndpointPoseAsync(endpointId, cancellationToken);
        recovery.SourceEndpointId = endpointId;
        recovery.LocationVerified = true;
        recovery.VerifiedX = endpointPose?.X;
        recovery.VerifiedY = endpointPose?.Y;
        recovery.LocationVerifiedBy = access.Actor;
        recovery.LocationVerifiedAt = now;
        recovery.Phase = RecoveryPhases.SourceSecured;
        recovery.SourceSecuredBy = access.Actor;
        recovery.SourceSecuredAt = now;
        var text = $"Carried by hand to {chosen.Code}" + (robot.IsOnline ? "" : " (robot offline: place recorded only)")
            + (string.IsNullOrWhiteSpace(note) ? "" : $": {note.Trim()}");
        var joined = string.Join("\n", new[] { recovery.AssessmentNote, text }.Where(n => !string.IsNullOrEmpty(n)));
        recovery.AssessmentNote = joined.Length <= 1000 ? joined : joined[..1000];
        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.SourceSecured, access, text);
        // The failed robot is out of the way and its cargo is off: the system asks for the rescue robot by itself.
        RequestRescueBySystem(job, recovery, "the failed robot is secured");
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogInformation("Job {JobNo}: failed robot {Robot} carried by hand to {Endpoint}; LOCALIZE {Command}",
            job.JobNo, robot.Code, chosen.Code, command);
        await WithdrawTrafficAsync(robotId, $"recovery_carried:{job.JobNo}");
        // Traffic still held what the robot covered where it broke down: rebuilt at the place it was carried to, so the zones
        // it left are free (lab V032 2026-12-02 PR-REL: carried from ROOM-B to EP-QUEUE-A, it kept ZONE-ROOM-B and the
        // rescue robot waited 12 minutes to cross the room).
        if (segmentedTraffic is not null && endpointPose is not null)
        {
            try
            {
                var rebuilt = await segmentedTraffic.ReconcileRobotAsync(robotId, endpointPose.X, endpointPose.Y, true,
                    System.Collections.Immutable.ImmutableArray<int>.Empty, robotReportsIdle: true, CancellationToken.None);
                if (!rebuilt.Ok)
                    logger.LogWarning("Job {JobNo}: traffic of carried robot {Robot} not rebuilt at {Endpoint}: {Reason}",
                        job.JobNo, robot.Code, chosen.Code, rebuilt.Reason);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "Job {JobNo}: traffic of carried robot {Robot} not rebuilt", job.JobNo, robot.Code);
            }
        }

        return recovery;
    }

    /// <summary>A STOP sent this recently counts as held while the robot's telemetry still says otherwise.</summary>
    private const double StopInFlightSeconds = 15;

    /// <summary>
    /// The robot holds still: offline, holding motion, or a STOP just went out to it (its telemetry reports the hold about a
    /// second later; sim 2026-11-30 C10: the unload right after the assessment's STOP was refused "not holding still").
    /// </summary>
    /// <summary>
    /// LOCALIZE of the failed robot. A STOP sent a moment ago (staff stopped it, then carried it) is still the robot's
    /// running command and LOCALIZE is refused as busy (sim PR2 2026-11-30: 60 ms apart): wait for that STOP, a few seconds
    /// at most, and send it again. Null when the robot still does not take it.
    /// </summary>
    private async Task<Guid?> LocalizeAfterStopAsync(Guid robotId, Guid endpointId)
    {
        var until = DateTimeOffset.UtcNow.AddSeconds(LocalizeAfterStopWaitSeconds);
        while (true)
        {
            var command = await fleet.LocalizeRobotAtEndpointAsync(robotId, endpointId, CancellationToken.None);
            if (command is not null || DateTimeOffset.UtcNow >= until)
                return command;
            var hold = await fleet.GetLatestHoldCommandAsync(robotId, CancellationToken.None);
            if (hold is not { Type: "STOP" } || (DateTimeOffset.UtcNow - hold.IssuedAt).TotalSeconds >= StopInFlightSeconds)
                return null; // busy with something else than a fresh STOP: nothing to wait for
            // Back on the network after an outage it may still report the NAVIGATE this backend closed while it was
            // away (sim PR2 2026-11-30: > 5 s): held by the STOP, it is told to let go of it now.
            await fleet.CancelClosedCommandOfHeldRobotAsync(robotId, CancellationToken.None);
            await Task.Delay(TimeSpan.FromMilliseconds(500), CancellationToken.None);
        }
    }

    private const int LocalizeAfterStopWaitSeconds = 8;

    /// <summary>How long the carry waits for the robot's answer to its LOCALIZE (it answers within a second).</summary>
    private const double LocalizeAnswerWaitSeconds = 5;

    /// <summary>
    /// The robot's answer to the LOCALIZE: the status when it refused or failed it; null when it took it, or did not
    /// answer in time (the place is recorded; its next telemetry shows where it believes it stands).
    /// </summary>
    private async Task<string?> LocalizeRefusedAsync(Guid command, CancellationToken cancellationToken)
    {
        var until = DateTimeOffset.UtcNow.AddSeconds(LocalizeAnswerWaitSeconds);
        while (true)
        {
            var state = await fleet.GetCommandStatusAsync(command, cancellationToken);
            switch (state?.Status)
            {
                case "REJECTED" or "FAILED" or "CANCELED" or "TIMEOUT" or "ABORTED":
                    return state.Value.Outcome is { Length: > 0 } outcome ? $"{state.Value.Status}: {outcome}" : state.Value.Status;
                case "COMPLETED" when state.Value.Outcome is { Length: > 0 } done && done != "SUCCEEDED":
                    return $"COMPLETED: {done}";
                case "COMPLETED":
                    return null;
            }

            if (state is null || DateTimeOffset.UtcNow >= until)
            {
                if (state is not null)
                    logger.LogWarning("LOCALIZE {Command} of a carried robot not answered in {Seconds} s ({Status})",
                        command, LocalizeAnswerWaitSeconds, state.Value.Status);
                return null;
            }

            await Task.Delay(200, cancellationToken);
        }
    }

    private async Task<bool> HoldingStillAsync(WaroTrans.Fleet.Contracts.RobotSnapshot? robot, CancellationToken cancellationToken)
    {
        if (robot is null || !robot.IsOnline || robot.MotionHeld)
        {
            return true;
        }

        return await fleet.GetLatestHoldCommandAsync(robot.Id, cancellationToken) is { Type: "STOP" } stop
               && stop.Status is "SENT" or "ACKED" or "RUNNING" or "COMPLETED"
               && (DateTimeOffset.UtcNow - stop.IssuedAt).TotalSeconds < StopInFlightSeconds;
    }

    // ------------------------------------------------------------------ custody (who holds each container)

    /// <summary>
    /// Who holds each container of the case now: the latest custody record, else the failed robot (the cargo has not been
    /// touched since the robot failed).
    /// </summary>
    public async Task<IReadOnlyDictionary<Guid, (string Type, Guid? Id)>> RecoveryCustodyAsync(
        JobRecoveryCase recovery, CancellationToken cancellationToken)
    {
        var records = await db.CargoTransferRecords.AsNoTracking()
            .Where(r => r.RecoveryCaseId == recovery.Id)
            .OrderBy(r => r.ConfirmedAt)
            .ToListAsync(cancellationToken);
        var custody = recovery.ContainerIds.ToDictionary(id => id, _ => (CustodyTypes.Robot, recovery.FromRobotId));
        foreach (var record in records.Where(r => custody.ContainsKey(r.ContainerId)))
            custody[record.ContainerId] = (record.ToCustodyType, record.ToCustodyId);
        return custody;
    }

    /// <summary>
    /// "Unload for recovery": staff scanned containers off the failed robot and now hold them (STAFF) or left them at a
    /// recovery point (RECOVERY_STATION). The robot must stand still. Some containers may stay on it; the second robot
    /// takes every one later, wherever it is. Warehouse stock does not change: the cargo is still in transit.
    /// </summary>
    public async Task<JobRecoveryCase> UnloadRecoveryCargoAsync(
        Guid jobId, RecoveryCaseAccess access, IReadOnlyList<HandoverStopScan> scans, string holder, Guid? endpointId, string? note,
        CancellationToken cancellationToken = default)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryOwner(recovery, access);
        var holderType = (holder ?? string.Empty).Trim().ToUpperInvariant();
        if (!CustodyTypes.Holders.Contains(holderType))
            throw new DomainValidationException("Say who holds the cargo now: STAFF or RECOVERY_STATION.", "recovery_holder_invalid");
        if (holderType == CustodyTypes.RecoveryStation && endpointId is null)
            throw new DomainValidationException("Say which recovery point the cargo was left at.", "recovery_holder_invalid");
        if (RecoveryRequiresSourceSecured && recovery.Phase is not null && recovery.AssessmentResult is null)
            throw new ConflictException("A technician has to confirm the robot cannot move first.", "recovery_assessment_required");

        var robot = recovery.FromRobotId is { } fromId ? await fleet.GetRobotAsync(fromId, cancellationToken) : null;
        if (!await HoldingStillAsync(robot, cancellationToken))
            throw new ConflictException($"Robot {robot.Code} is not holding still. Stop it before taking cargo off.", "robot_not_stopped");

        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        var onRobot = custody.Where(c => c.Value.Type == CustodyTypes.Robot && c.Value.Id == recovery.FromRobotId).Select(c => c.Key).ToHashSet();
        var ids = (scans ?? []).Select(scan => scan.ContainerId).ToHashSet();
        if (ids.Count == 0 || !ids.IsSubsetOf(onRobot))
            throw new DomainValidationException("Scan only containers still on the failed robot.", "recovery_containers_mismatch");
        await VerifyContainerScansAsync(ids, scans, cancellationToken);

        var now = DateTimeOffset.UtcNow;
        var holderId = holderType == CustodyTypes.Staff ? access.Actor : endpointId;
        foreach (var containerId in ids)
        {
            var key = $"{recovery.Id:N}:{containerId:N}:unload";
            if (await db.CargoTransferRecords.AnyAsync(r => r.IdempotencyKey == key, cancellationToken))
                continue;
            db.CargoTransferRecords.Add(new CargoTransferRecord
            {
                Id = Guid.NewGuid(), RecoveryCaseId = recovery.Id, JobId = job.Id, ContainerId = containerId,
                FromCustodyType = CustodyTypes.Robot, FromCustodyId = recovery.FromRobotId,
                ToCustodyType = holderType, ToCustodyId = holderId, TransferEndpointId = endpointId,
                ConfirmedBy = access.Actor, ConfirmedAt = now, IdempotencyKey = key,
                Note = string.IsNullOrWhiteSpace(note) ? null : note.Trim()[..Math.Min(note.Trim().Length, 500)]
            });
        }

        recovery.Version++;
        RecordRecovery(job, recovery, RecoveryEventKinds.Unloaded, access, $"{ids.Count} container(s) to {holderType}");
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogInformation("Job {JobNo}: {Count} container(s) unloaded from the failed robot to {Holder}", job.JobNo, ids.Count, holderType);
        return recovery;
    }

    /// <summary>
    /// Manual disposition (WAROTRANS_PAYLOAD_RECOVERY_DESIGN.md 12.1): staff scanned containers off the failed robot and
    /// take them off the Job: RETURN_TO_STORAGE (back to a shelf) or QUARANTINE_CARGO (kept aside for a problem). Each
    /// container fails off the Job with a CONTAINER issue and Warehouse holds it where the robot stands; the issue's
    /// resolution says where it ends up (a shelf, scrapped …). With nothing left the case closes RESOLVED_MANUALLY and the
    /// Job ends (COMPLETED when something was delivered before, else FAILED). Others may still go to the second robot.
    /// </summary>
    /// <param name="storageLocationId">RETURN_TO_STORAGE: the shelf the containers go back to; null: each one's own source shelf.</param>
    /// <param name="locationCode">RETURN_TO_STORAGE: the shelf label staff scanned there (must be that shelf).</param>
    public async Task<JobRecoveryCase> ResolveRecoveryManuallyAsync(
        Guid jobId, RecoveryCaseAccess access, string disposition, IReadOnlyList<HandoverStopScan> scans, string? problemCode,
        string? note, CancellationToken cancellationToken = default, Guid? storageLocationId = null, short? levelNo = null,
        string? locationCode = null)
    {
        await using var transaction = await JobWriteLock.AcquireAsync(db, jobId, cancellationToken);
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        EnsureRecoveryOwner(recovery, access);
        var kind = (disposition ?? string.Empty).Trim().ToUpperInvariant();
        if (kind is not (RecoveryDispositions.ReturnToStorage or RecoveryDispositions.QuarantineCargo))
            throw new DomainValidationException("Choose RETURN_TO_STORAGE or QUARANTINE_CARGO.", "recovery_disposition_invalid");
        // Taking cargo off the request is an Administrator's decision; staff carry it out (2026-12-03).
        var allowed = recovery.Decision switch
        {
            RecoveryDecisions.Quarantine => RecoveryDispositions.QuarantineCargo,
            RecoveryDecisions.ReturnToStorage or RecoveryDecisions.CancelRemaining => RecoveryDispositions.ReturnToStorage,
            _ => null
        };
        if (allowed is null)
            throw new ConflictException("An administrator has to decide to take this cargo off the request first.", "recovery_decision_required");
        if (allowed != kind)
            throw new ConflictException($"The administrator decided {recovery.Decision}: use {allowed}.", "recovery_decision_mismatch");
        if (recovery.Status == JobRecoveryStatuses.TargetAssigned)
            throw new ConflictException("Call the second robot back before taking the cargo off by hand.", "recovery_target_assigned");

        var robot = recovery.FromRobotId is { } fromId ? await fleet.GetRobotAsync(fromId, cancellationToken) : null;
        if (!await HoldingStillAsync(robot, cancellationToken))
            throw new ConflictException($"Robot {robot.Code} is not holding still. Stop it before taking cargo off.", "robot_not_stopped");

        var onBoard = job.JobContainers.Where(c => c.Status == JobContainerStatus.ONBOARD).Select(c => c.ContainerId).ToHashSet();
        var ids = (scans ?? []).Select(scan => scan.ContainerId).ToHashSet();
        if (ids.Count == 0 || !ids.IsSubsetOf(onBoard))
            throw new DomainValidationException("Scan only containers of this recovery that are still on the Job.", "recovery_containers_mismatch");
        await VerifyContainerScansAsync(ids, scans, cancellationToken);
        // Back to storage means on a shelf now: the shelf each container goes to, confirmed by its scanned label.
        var shelves = kind == RecoveryDispositions.ReturnToStorage
            ? await ReturnShelvesAsync(job, ids, storageLocationId, levelNo, locationCode, cancellationToken)
            : new Dictionary<Guid, (Guid Location, short Level)>();
        var code = kind == RecoveryDispositions.ReturnToStorage
            ? ReturnedToStorageCode
            : ContainerProblemFor(problemCode, atInspection: false);
        var reason = (kind == RecoveryDispositions.ReturnToStorage
                ? "Payload recovery: taken off by hand, to be returned to storage."
                : "Payload recovery: taken off by hand and quarantined.")
            + (string.IsNullOrWhiteSpace(note) ? string.Empty : $" {note.Trim()}");
        if (reason.Length > 500) reason = reason[..500];

        var now = DateTimeOffset.UtcNow;
        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        var anchor = OrderedSteps(job).LastOrDefault(x => x.Step.Status != JobStepStatus.PENDING);
        var failures = new List<ContainerFailure>();
        foreach (var containerId in ids)
        {
            failures.Add(await FailContainerCoreAsync(job, anchor.Step ?? OrderedSteps(job).First().Step, containerId, code, reason, now, cancellationToken));
            var from = custody.TryGetValue(containerId, out var held) ? held : (CustodyTypes.Robot, recovery.FromRobotId);
            var key = $"{recovery.Id:N}:{containerId:N}:resolve";
            if (!await db.CargoTransferRecords.AnyAsync(r => r.IdempotencyKey == key, cancellationToken))
            {
                db.CargoTransferRecords.Add(new CargoTransferRecord
                {
                    Id = Guid.NewGuid(), RecoveryCaseId = recovery.Id, JobId = job.Id, ContainerId = containerId,
                    FromCustodyType = from.Item1, FromCustodyId = from.Item2,
                    ToCustodyType = kind == RecoveryDispositions.ReturnToStorage ? CustodyTypes.Stored : CustodyTypes.WarehouseHold,
                    ToCustodyId = shelves.TryGetValue(containerId, out var shelf) ? shelf.Location : null,
                    ConfirmedBy = access.Actor, ConfirmedAt = now, IdempotencyKey = key, Note = kind
                });
            }
        }

        var left = job.JobContainers.Where(c => c.Status == JobContainerStatus.ONBOARD).Select(c => c.ContainerId).ToList();
        recovery.ContainerIds = left;
        RecordRecovery(job, recovery, RecoveryEventKinds.ResolvedManually, access, $"{ids.Count} container(s): {kind}");
        if (left.Count == 0)
        {
            RecordRecovery(job, recovery, RecoveryEventKinds.Closed, access, kind);
            recovery.Status = ClosedByHandStatus(recovery);
            recovery.ConfirmedBy = access.Actor;
            recovery.ConfirmedAt = now;
            recovery.Note = kind;
            recovery.ResolvedAt = now;
            if (job.Status == JobStatus.RECOVERY_REQUIRED)
            {
                // Something was delivered before the robot failed: the Job did what it could; nothing at all: it failed.
                var delivered = job.JobContainers.Any(c => c.Status == JobContainerStatus.DELIVERED);
                foreach (var (task, open) in OrderedSteps(job).Where(x => x.Step.Status is JobStepStatus.PENDING or JobStepStatus.READY
                             or JobStepStatus.WAITING or JobStepStatus.EXECUTING))
                {
                    open.Status = JobStepStatus.SKIPPED;
                    task.Status = JobTaskStatus.SKIPPED;
                }

                job.Status = delivered ? JobStatus.COMPLETED : JobStatus.FAILED;
                job.CompletedAt = now;
                job.FailureCode = delivered ? null : PayloadResolvedManuallyCode;
                job.FailureMessage = delivered ? null : reason;
                _pendingEvents.Add(new JobStatusChanged(job.Id, job.JobNo, job.Status.ToString(), AssignedRobot(job), job.FailureCode));
            }
        }

        recovery.Version++;
        await SaveAndPublishAsync(cancellationToken, transaction);
        logger.LogWarning("Job {JobNo}: {Count} container(s) taken off by hand in recovery ({Disposition})", job.JobNo, ids.Count, kind);

        var heldAt = recovery.SourceEndpointId ?? recovery.RecoveryEndpointId;
        foreach (var failure in failures)
        {
            var containerId = failure.Container.ContainerId;
            if (shelves.TryGetValue(containerId, out var shelf) && warehouse is not null)
            {
                try
                {
                    // On its shelf now: STORED there and counted in stock (no issue: nothing is wrong with it).
                    await warehouse.ReturnContainerToStorageAsync(containerId, shelf.Location, shelf.Level,
                        $"Payload recovery of {job.JobNo}: returned to storage by hand", access.Actor, CancellationToken.None);
                    continue;
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    // Recorded on the Job but not in stock: an issue asks someone to put it right.
                    logger.LogError(ex, "Job {JobNo}: container {ContainerId} returned by hand but not stored", job.JobNo, containerId);
                }
            }

            await ReportRecoveryContainerAsync(job, failure, kind, heldAt, access.Actor, cancellationToken);
        }

        return recovery;
    }

    /// <summary>A container taken back to storage by hand in a payload recovery (it left the Job, nothing is wrong with it).</summary>
    public const string ReturnedToStorageCode = "RETURNED_TO_STORAGE";

    /// <summary>
    /// The shelf the containers went back on. The scanned shelf label is the truth: whatever active shelf of the Job's
    /// warehouse carries it (its own source shelf, another free one, or any shelf for cargo that came from a gate). When a
    /// shelf is named as well, the label must be that shelf. Level: the one given, else the source level on that same
    /// shelf, else 1.
    /// </summary>
    private async Task<Dictionary<Guid, (Guid Location, short Level)>> ReturnShelvesAsync(
        Job job, IReadOnlyCollection<Guid> ids, Guid? storageLocationId, short? levelNo, string? locationCode,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(locationCode))
            throw new DomainValidationException("Scan the label of the shelf you put the cargo back on.", "recovery_location_scan_required");
        if (levelNo is < 1)
            throw new DomainValidationException("Shelf level starts at 1.", "container_level_invalid");
        if (warehouse is null)
            throw new AppException("Shelves cannot be checked now.", 503, "warehouse_unavailable");
        if (storageLocationId is null)
        {
            var map = await navigation.GetMapVersionAsync(job.MapVersionId, cancellationToken);
            var scannedShelf = map is null ? null : await warehouse.FindStorageLocationByCodeAsync(map.WarehouseId, locationCode, cancellationToken);
            if (scannedShelf is null)
                throw new DomainValidationException($"No shelf of this warehouse has the label '{locationCode.Trim()}'.", "recovery_location_unknown");
            return ids.ToDictionary(id => id, id => (scannedShelf.Id, levelNo
                ?? (ContextGuid(job, id, "source.storageLocationId") == scannedShelf.Id ? (short?)ContextInt(job, id, "source.levelNo") : null)
                ?? (short)1));
        }

        var shelves = new Dictionary<Guid, (Guid, short)>();
        foreach (var id in ids)
        {
            var location = storageLocationId ?? ContextGuid(job, id, "source.storageLocationId")
                ?? throw new DomainValidationException("This container has no shelf of its own: choose the shelf.", "recovery_location_required");
            var level = levelNo ?? (short)(ContextInt(job, id, "source.levelNo") ?? 1);
            shelves[id] = (location, level);
        }

        if (warehouse is null)
            throw new AppException("Shelves cannot be checked now.", 503, "warehouse_unavailable");
        var locations = await warehouse.GetStorageLocationsAsync(shelves.Values.Select(s => s.Item1).Distinct().ToList(), cancellationToken);
        foreach (var (id, (location, _)) in shelves)
        {
            var shelf = locations.FirstOrDefault(l => l.Id == location);
            if (shelf is null || !shelf.IsActive)
                throw new DomainValidationException("That shelf does not exist or is not in use.", "storage_location_not_found");
            if (!string.Equals(shelf.Code, locationCode.Trim(), StringComparison.OrdinalIgnoreCase))
                throw new DomainValidationException(
                    $"The scanned label is not shelf {shelf.Code}, where this cargo goes back. Put it there and scan that label.",
                    "recovery_location_mismatch");
        }

        return shelves;
    }

    /// <summary>A value of the task that serves this container on its own (source / destination of its request line).</summary>
    private static Guid? ContextGuid(Job job, Guid containerId, string key) =>
        ContextOf(job, containerId, key) is { ValueKind: JsonValueKind.String } value && Guid.TryParse(value.GetString(), out var id) ? id : null;

    private static int? ContextInt(Job job, Guid containerId, string key) =>
        ContextOf(job, containerId, key) is { ValueKind: JsonValueKind.Number } value && value.TryGetInt32(out var n) ? n : null;

    private static JsonElement? ContextOf(Job job, Guid containerId, string key)
    {
        foreach (var task in job.JobTasks)
        {
            if (task.ContextValues.TryGetValue("containerId", out var own) && own.ValueKind == JsonValueKind.String
                && own.GetString() == containerId.ToString() && task.ContextValues.TryGetValue(key, out var value))
                return value;
        }

        return null;
    }

    /// <summary>The Job ended because its cargo was taken off by hand in a payload recovery.</summary>
    public const string PayloadResolvedManuallyCode = "payload_resolved_manually";

    private async Task ReportRecoveryContainerAsync(
        Job job, ContainerFailure failure, string disposition, Guid? heldAt, Guid? actorId, CancellationToken cancellationToken)
    {
        if (issueReporter is null) return;
        var containerId = failure.Container.ContainerId;
        try
        {
            var issueId = await issueReporter.ReportContainerProblemAsync(
                new ContainerProblemDraft(
                    $"recovery:{job.Id:N}:{containerId:N}", job.Id, job.JobNo, null, null, containerId,
                    failure.Container.TransportRequestId, AssignedRobot(job), actorId, failure.Code, [failure.Code],
                    $"{failure.Reason} Taken off Job {job.JobNo} after its robot failed ({disposition}). "
                    + (disposition == RecoveryDispositions.ReturnToStorage
                        ? "Resolve this issue with the shelf it goes back to."
                        : "Keep it aside until the problem is checked."),
                    RemovedFromJob: true, HeldAtEndpointId: heldAt),
                cancellationToken);
            if (containerHolds is not null)
                await containerHolds.HoldAsync(
                    new ContainerHoldRequest(containerId, failure.Code, issueId, ContainerHoldMode.NOW, heldAt, job.Id, actorId, failure.Reason),
                    cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogError(exception, "Job {JobNo}: container {ContainerId} taken off in recovery but its issue or hold failed", job.JobNo, containerId);
        }
    }

    /// <summary>The transfer to the second robot: one custody record per container, from wherever it was.</summary>
    private async Task RecordLoadOnRecoveryRobotAsync(
        JobRecoveryCase recovery, Guid target, Guid? confirmedBy, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var custody = await RecoveryCustodyAsync(recovery, cancellationToken);
        foreach (var (containerId, from) in custody)
        {
            var key = $"{recovery.Id:N}:{containerId:N}:load";
            if (await db.CargoTransferRecords.AnyAsync(r => r.IdempotencyKey == key, cancellationToken))
                continue;
            db.CargoTransferRecords.Add(new CargoTransferRecord
            {
                Id = Guid.NewGuid(), RecoveryCaseId = recovery.Id, JobId = recovery.JobId, ContainerId = containerId,
                FromCustodyType = from.Type, FromCustodyId = from.Id, ToCustodyType = CustodyTypes.Robot, ToCustodyId = target,
                TransferEndpointId = recovery.RecoveryEndpointId, ConfirmedBy = confirmedBy, ConfirmedAt = now, IdempotencyKey = key
            });
        }
    }

    // ------------------------------------------------------------------ recovery points

    /// <summary>
    /// Where the failed robot (<paramref name="forSource"/>) or the second robot may go: wait points (QUEUE …) of the Job's
    /// map, plus parking places for the second robot. Ranked free first, then by the length of the way from the cargo.
    /// The second robot never gets the failed robot's place.
    /// </summary>
    public async Task<IReadOnlyList<RecoveryEndpointCandidate>> ListRecoveryEndpointCandidatesAsync(
        Guid jobId, bool forSource, CancellationToken cancellationToken = default)
    {
        var (job, recovery) = await LoadRecoveryAsync(jobId, cancellationToken);
        return await RecoveryEndpointCandidatesAsync(job, recovery, forSource, cancellationToken);
    }

    private async Task<IReadOnlyList<RecoveryEndpointCandidate>> RecoveryEndpointCandidatesAsync(
        Job job, JobRecoveryCase recovery, bool forSource, CancellationToken cancellationToken)
    {
        var configured = WaitPoints.ConfiguredCodes(freeEndpoints?.FallbackEndpointCodes, trafficOptions?.Value.DeadlockRetreatEndpointCodes);
        var endpoints = (await navigation.GetEndpointsOnMapAsync(job.MapVersionId, cancellationToken))
            // The recovery point is the queue point (one on the lab map): it is where the second robot takes the cargo.
            // The failed robot, when it may drive at all, goes out of the way to a free parking place, the queue point
            // only when no parking place is free.
            .Where(e => WaitPoints.IsStandAside(e, configured))
            .ToList();
        if (endpoints.Count == 0)
            return [];

        var source = recovery.FromRobotId is { } fromId ? await fleet.GetRobotAsync(fromId, cancellationToken) : null;
        // Where the cargo is: the place a technician confirmed, else the robot's pose, else its last pose.
        var origin = recovery.VerifiedX is { } vx && recovery.VerifiedY is { } vy ? (vx, vy)
            : source is not null ? (source.PoseX, source.PoseY)
            : (recovery.LastPoseX ?? 0, recovery.LastPoseY ?? 0);

        var taken = new HashSet<Guid>();
        var others = new List<(double X, double Y)>();
        var radius = 0.35;
        if (freeEndpoints is not null && source is not null)
        {
            var (t, o) = await freeEndpoints.TakenAsync(source, job.Id, cancellationToken);
            taken = t;
            others = o.ToList();
            radius = freeEndpoints.OccupiedRadiusMeters;
        }

        CostGridHolder grid = new(trafficOptions?.Value.SemanticMapDirectory);
        var list = new List<RecoveryEndpointCandidate>();
        // A failed robot set down right in front of another robot blocks it for good: it will not drive away (sim PR1
        // 2026-12-01: carried to PARKING-A, 0.6 m in front of the robot that had backed off to PARKING-B, which then
        // stood there until the end). Such places go last, still offered when nothing else is free.
        var inFrontOfRobot = new HashSet<Guid>();
        foreach (var e in endpoints)
        {
            if (forSource && others.Any(r => Math.Sqrt(Math.Pow(r.X - e.X, 2) + Math.Pow(r.Y - e.Y, 2)) <= FailedRobotClearanceMeters))
                inFrontOfRobot.Add(e.Id);
        }

        foreach (var e in endpoints)
        {
            var straight = Math.Sqrt(Math.Pow(e.X - origin.Item1, 2) + Math.Pow(e.Y - origin.Item2, 2));
            double? path = grid.PathMeters(origin.Item1, origin.Item2, e.X, e.Y);
            string? unsuitable = null;
            if (!forSource && (e.Id == recovery.SourceEndpointId || straight <= Math.Max(e.PositionTolerance, radius)))
                unsuitable = "failed_robot_there";
            else if (taken.Contains(e.Id))
                unsuitable = "taken";
            else if (others.Any(r => Math.Sqrt(Math.Pow(r.X - e.X, 2) + Math.Pow(r.Y - e.Y, 2)) <= Math.Max(e.PositionTolerance, radius)))
                unsuitable = "robot_standing_there";
            else if (path is null && grid.Loaded)
                unsuitable = "no_path";
            list.Add(new RecoveryEndpointCandidate(e.Id, e.Code, e.Name, e.EndpointType.ToString(), Math.Round(straight, 2),
                path is { } p ? Math.Round(p, 2) : null, unsuitable));
        }

        // The failed robot is carried there by hand: a place it could not drive to (no_path) serves as well. Sim PR1
        // 2026-12-01: the only place clear of the other robot (QUEUE-A) was "no_path" and came after PARKING-A, right in
        // front of that robot, which then stood behind the failed one for good.
        return list
            .OrderBy(c => c.Unsuitable is null || (forSource && c.Unsuitable == "no_path") ? 0 : 1)
            .ThenBy(c => inFrontOfRobot.Contains(c.EndpointId) ? 1 : 0)
            .ThenBy(c => c.Unsuitable is null ? 0 : 1)
            // The failed robot prefers a parking place, the second robot the recovery (queue) point.
            .ThenBy(c => forSource
                ? (c.EndpointType == nameof(EndpointType.PARK) ? 0 : 1)
                : (c.EndpointType == nameof(EndpointType.PARK) ? 1 : 0))
            .ThenBy(c => c.PathMeters ?? c.DistanceMeters)
            .ThenBy(c => c.Code, StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>A place for the failed robot this close to another robot comes last (it would stand in that robot's way).</summary>
    private const double FailedRobotClearanceMeters = 1.0;

    /// <summary>The map's costmap, loaded once per call, for path lengths; nothing when no bundle is configured.</summary>
    private sealed class CostGridHolder(string? directory)
    {
        private readonly RouteCostEvaluator.CostGrid? _grid =
            !string.IsNullOrWhiteSpace(directory) && Directory.Exists(directory.Trim()) ? RouteCostEvaluator.FromBundle(directory.Trim()) : null;

        public bool Loaded => _grid is not null;

        public double? PathMeters(double sx, double sy, double gx, double gy)
        {
            if (_grid is null)
                return null;
            try
            {
                var route = RouteCostEvaluator.Plan(_grid, sx, sy, gx, gy);
                return route.Found ? route.LengthMeters : null;
            }
            catch (Exception)
            {
                return null;
            }
        }
    }

    // ------------------------------------------------------------------ the second robot's MOVE

    /// <summary>
    /// A Job in RECOVERY_REQUIRED does not advance, but its recovery MOVEs do: a result moves the case on (arrived,
    /// failed → a person decides), and a MOVE woken from a wait (traffic, queue point) is sent again.
    /// </summary>
    private async Task SyncRecoveryAsync(Job job, CancellationToken cancellationToken, IDbContextTransaction? transaction)
    {
        var recovery = await db.JobRecoveryCases.FirstOrDefaultAsync(c => c.JobId == job.Id && c.ResolvedAt == null, cancellationToken);
        if (recovery is null)
            return;

        var changed = false;
        foreach (var stepId in new[] { recovery.MoveStepId })
        {
            var entry = OrderedSteps(job).FirstOrDefault(x => x.Step.Id == stepId);
            if (entry.Step is not { } step)
                continue;
            switch (step.Status)
            {
                case JobStepStatus.READY:
                    var key = await db.WorkflowSteps.AsNoTracking().Where(s => s.Id == step.WorkflowStepId)
                        .Select(s => s.StepKey).FirstOrDefaultAsync(cancellationToken) ?? step.Id.ToString("N");
                    await StartMoveAsync(job, entry.Task, step, key, cancellationToken);
                    changed = true;
                    break;
                case JobStepStatus.COMPLETED when recovery.Phase == RecoveryPhases.TargetEnRoute:
                    recovery.Phase = RecoveryPhases.AwaitingTransfer;
                    recovery.Version++;
                    RecordRecovery(job, recovery, RecoveryEventKinds.RescuerArrived, detail: "at the transfer point: load it (scan)");
                    changed = true;
                    break;
                case JobStepStatus.FAILED or JobStepStatus.CANCELLED
                    when recovery.Phase is RecoveryPhases.TargetEnRoute && recovery.RescueMode is not null:
                    // The second robot did not get there. Chosen by the system: the system sends another one. Named by
                    // a person: the case waits for that person to choose again, and is told so.
                    var failedRobot = recovery.ToRobotId;
                    entry.Step.Status = JobStepStatus.SKIPPED;
                    entry.Task.Status = JobTaskStatus.SKIPPED;
                    recovery.Status = JobRecoveryStatuses.Open;
                    recovery.ToRobotId = null;
                    recovery.RecoveryEndpointId = null;
                    recovery.MoveStepId = null;
                    recovery.Phase = recovery.SourceSecuredAt is not null ? RecoveryPhases.SourceSecured : RecoveryPhases.Assessed;
                    if (recovery.RescueMode == RescueModes.Robot)
                    {
                        // Named by an Administrator: they are told; the system chooses the next robot meanwhile.
                        RequestRescue(recovery, RescueModes.System, null, null, null);
                        if (failedRobot is { } named && await fleet.GetRobotAsync(named, cancellationToken) is { } namedRobot)
                            _pendingEvents.Add(new DispatchReservationDropped(job.Id, job.JobNo, named, namedRobot.Code,
                                $"recovery_move_{step.Status.ToString().ToLowerInvariant()}", Recovery: true));
                    }

                    RecordRecovery(job, recovery, RecoveryEventKinds.RescuerFailed, detail: $"the rescue robot did not get there ({step.Status})");
                    // PR-U19: never silently forever: after MaxRecoveryMoveAttempts failed rescues a person decides.
                    await StopAfterTooManyRescueFailuresAsync(job, recovery, cancellationToken);
                    recovery.Version++;
                    changed = true;
                    logger.LogWarning("Job {JobNo}: recovery MOVE {Step} {Status}; {Next}", job.JobNo, step.Id, step.Status,
                        recovery.Phase == RecoveryPhases.InterventionRequired ? "a person has to decide" : "the robot is chosen again");
                    break;
                case JobStepStatus.FAILED or JobStepStatus.CANCELLED
                    when recovery.Phase is RecoveryPhases.TargetEnRoute:
                    recovery.Phase = RecoveryPhases.InterventionRequired;
                    recovery.ExceptionKind ??= RecoveryExceptions.Escalated;
                    recovery.EscalatedAt ??= DateTimeOffset.UtcNow;
                    recovery.EscalationReason ??= "The rescue robot did not reach the transfer point.";
                    RecordRecovery(job, recovery, RecoveryEventKinds.Escalated, detail: recovery.EscalationReason);
                    recovery.Version++;
                    changed = true;
                    logger.LogWarning("Job {JobNo}: recovery MOVE {Step} {Status}; a person has to decide", job.JobNo, step.Id, step.Status);
                    break;
            }
        }

        if (changed)
            await SaveAndPublishAsync(cancellationToken, transaction);
    }

    /// <summary>
    /// How many rescue robots failed this case since the Administrators last decided on it, the one just recorded included
    /// (it is not saved yet).
    /// </summary>
    private async Task<int> RescueFailuresAsync(JobRecoveryCase recovery, CancellationToken cancellationToken)
    {
        var since = recovery.DecidedAt ?? DateTimeOffset.MinValue;
        var saved = await db.RecoveryCaseEvents.CountAsync(
            e => e.CaseId == recovery.Id && e.Kind == RecoveryEventKinds.RescuerFailed && e.At > since, cancellationToken);
        var pending = db.ChangeTracker.Entries<RecoveryCaseEvent>()
            .Count(e => e.State == EntityState.Added && e.Entity.CaseId == recovery.Id && e.Entity.Kind == RecoveryEventKinds.RescuerFailed);
        return saved + pending;
    }

    /// <summary>
    /// After <c>MaxRecoveryMoveAttempts</c> failed rescue robots the system stops sending more: the case needs a person
    /// (INTERVENTION_REQUIRED) and the Administrators are told. Deciding WAIT_FOR_ROBOT starts the system's choice again.
    /// </summary>
    private async Task StopAfterTooManyRescueFailuresAsync(Job job, JobRecoveryCase recovery, CancellationToken cancellationToken)
    {
        var limit = Math.Max(1, recoveryOptions?.Value.MaxRecoveryMoveAttempts ?? 3);
        var failures = await RescueFailuresAsync(recovery, cancellationToken);
        if (failures < limit || recovery.Status != JobRecoveryStatuses.Open)
            return;
        ClearRescueRequest(recovery);
        recovery.WaitingReason = null;
        recovery.WaitingSince = null;
        recovery.Phase = RecoveryPhases.InterventionRequired;
        recovery.ExceptionKind = RecoveryExceptions.Escalated;
        recovery.EscalatedAt = DateTimeOffset.UtcNow;
        recovery.EscalationReason = $"{failures} rescue robot(s) failed to reach the transfer point: decide how the cargo goes on.";
        RecordRecovery(job, recovery, RecoveryEventKinds.Escalated, detail: recovery.EscalationReason);
    }
}
