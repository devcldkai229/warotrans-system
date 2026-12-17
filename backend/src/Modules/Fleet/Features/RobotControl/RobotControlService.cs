using WaroTrans.Fleet.Contracts;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.BuildingBlocks.Mqtt;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Features.TeleopRobot;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Services;

namespace WaroTrans.Fleet.Features.RobotControl;

/// <summary>REQUESTED → ACCEPTED → STOPPED_VERIFIED, or REJECTED / UNKNOWN. Never "stopped" without the robot saying so.</summary>
public static class StopStates
{
    public const string None = "NONE";
    public const string Requested = "REQUESTED";
    public const string Accepted = "ACCEPTED";
    public const string StoppedVerified = "STOPPED_VERIFIED";
    public const string Rejected = "REJECTED";
    public const string Unknown = "UNKNOWN";
}

public sealed record StopStateResponse(
    Guid RobotId,
    string State,
    bool MotionHeld,
    Guid? CommandId,
    string? Mode,
    string? CommandStatus,
    string? Outcome,
    string? ErrorCode,
    DateTimeOffset? IssuedAt,
    DateTimeOffset? CompletedAt);

public sealed record ManualLeaseResponse(
    Guid RobotId,
    bool Active,
    Guid? HolderId,
    string? HolderName,
    DateTimeOffset? Until,
    bool HeldByMe,
    Guid? LeaseId = null,
    bool Sequenced = false,
    DateTimeOffset? ServerTime = null);

public sealed record MaintenanceChecklist(
    bool SensorsOk,
    bool LocalizationOk,
    bool StopTestOk,
    bool TrafficClear,
    string? Notes);

public sealed record MaintenanceRecordResponse(
    Guid Id,
    string Reason,
    string? StartedByName,
    DateTimeOffset StartedAt,
    string? CompletedByName,
    DateTimeOffset? CompletedAt,
    string? ChecklistJson,
    string? Notes);

/// <summary>
/// Robot-level control outside of jobs: STOP / PAUSE / RESUME (RB-03), the exclusive manual-drive lease (RB-04),
/// maintenance sessions (RB-08) and system actions (RB-09).
/// </summary>
public sealed partial class RobotControlService(
    FleetDbContext db,
    IMqttRobotCommandPublisher publisher,
    IIntegrationEventPublisher events,
    ICurrentUser currentUser,
    IHttpContextAccessor httpContextAccessor,
    IAuditTrail audit,
    TimeProvider clock,
    WaroTrans.Navigation.Contracts.INavigationModule? navigation = null,
    WaroTrans.Fleet.Contracts.IRobotWorkQuery? work = null,
    IOptions<ManualDriveOptions>? manualDrive = null,
    IOptions<WaroTrans.Fleet.Traffic.TrafficOptions>? traffic = null,
    WaroTrans.Fleet.Features.TechnicalTickets.TechnicalTicketService? tickets = null)
{
    /// <summary>A lease is renewed by the client while the operator keeps driving; it lapses on its own otherwise.</summary>
    public static readonly TimeSpan LeaseDuration = TimeSpan.FromSeconds(30);

    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    // ------------------------------------------------------------------ STOP / PAUSE / RESUME (RB-03)

    public async Task<StopStateResponse> StopAsync(Guid robotId, string mode, string? reason, CancellationToken cancellationToken)
    {
        var robot = await LoadAsync(robotId, cancellationToken);
        if (!robot.IsOnline)
        {
            throw new ConflictException(
                $"Robot {robot.Code} is offline: the stop cannot be delivered. Its state is UNKNOWN; use the physical E-stop.",
                "robot_offline");
        }

        var payload = new StopCommandPayload { Mode = mode, Reason = Trim(reason, 200) };
        await SendAsync(robot, RobotCommandType.STOP, RobotCommandTypes.Stop, payload, cancellationToken);
        return await GetStopStateAsync(robotId, cancellationToken);
    }

    /// <summary>See <see cref="WaroTrans.Fleet.Contracts.IFleetModule.ClearOpenCommandsAsync"/>.</summary>
    public async Task<int> ClearOpenCommandsAsync(Guid robotId, Guid? keep, string reason, CancellationToken cancellationToken)
    {
        // Set-based: robot results land at the same moment (the STOP cancels the goal); tracked entities would fail
        // their concurrency check against them.
        var now = clock.GetUtcNow();
        var open = await db.RobotCommands.AsNoTracking()
            .Where(c => c.RobotId == robotId && c.Id != keep
                && (c.Status == RobotCommandStatus.SENT || c.Status == RobotCommandStatus.ACKED || c.Status == RobotCommandStatus.RUNNING))
            .Select(c => new { c.Id, c.Type, c.JobAssignmentId })
            .ToListAsync(cancellationToken);
        var ids = open.Select(c => c.Id).ToList();
        if (ids.Count > 0)
        {
            await db.RobotCommands
                .Where(c => ids.Contains(c.Id)
                    && (c.Status == RobotCommandStatus.SENT || c.Status == RobotCommandStatus.ACKED || c.Status == RobotCommandStatus.RUNNING))
                .ExecuteUpdateAsync(set => set
                    .SetProperty(c => c.Status, RobotCommandStatus.CANCELED)
                    .SetProperty(c => c.Outcome, "CLEARED")
                    .SetProperty(c => c.ErrorCode, "EMERGENCY_STOP")
                    .SetProperty(c => c.CompletedAt, now), cancellationToken);

            // The Job assignments of those commands end with them: one left open kept the Job "on this robot" in Fleet,
            // so no other robot could be sent for it (lab V030 2026-11-30: the second robot of a payload recovery was
            // refused with a duplicate active assignment of the failed robot's Job).
            var assignmentIds = open.Where(c => c.JobAssignmentId is not null).Select(c => c.JobAssignmentId!.Value).Distinct().ToList();
            if (assignmentIds.Count > 0)
            {
                await db.JobAssignments
                    .Where(a => assignmentIds.Contains(a.Id) && a.Status != JobAssignmentStatus.ENDED)
                    .ExecuteUpdateAsync(set => set
                        .SetProperty(a => a.Status, JobAssignmentStatus.ENDED)
                        .SetProperty(a => a.EndedAt, now)
                        .SetProperty(a => a.EndReason, AssignmentEndReason.CANCELLED), cancellationToken);
            }
        }

        var hasAssignedJob = work is not null && await work.HasAssignedJobAsync(robotId, cancellationToken);
        await db.Robots
            .Where(r => r.Id == robotId && r.CurrentCommandId != null && r.CurrentCommandId != keep)
            .ExecuteUpdateAsync(set => set
                .SetProperty(r => r.CurrentCommandId, (Guid?)null)
                .SetProperty(r => r.Status, r => r.Status == RobotStatus.EXECUTING
                    ? (hasAssignedJob ? RobotStatus.EXECUTING : (r.IsOnline ? RobotStatus.AVAILABLE : RobotStatus.OFFLINE))
                    : r.Status)
                .SetProperty(r => r.UpdatedAt, now), cancellationToken);

        var status = await db.Robots.AsNoTracking().Where(r => r.Id == robotId).Select(r => r.Status).FirstAsync(cancellationToken);
        await RobotStateJournal.WriteAsync(db, robotId, status, "emergency_stop", RobotStateEventSource.OPERATOR, cancellationToken);
        await audit.RecordAsync(
            new AuditEntry("robot.commands_cleared", "ROBOT", robotId,
                After: new Dictionary<string, object?> { ["cleared"] = open.Count, ["commands"] = open.Select(c => c.Type.ToString()).ToList() },
                Reason: reason),
            cancellationToken);
        return open.Count;
    }

    public async Task<StopStateResponse> ResumeAsync(
        Guid robotId, CancellationToken cancellationToken, bool fromJobResume = false)
    {
        var robot = await LoadAsync(robotId, cancellationToken);
        if (!fromJobResume)
            await EnsureNoOperatorPausedJobAsync(robot.Id, cancellationToken);
        if (!robot.IsOnline)
        {
            throw new ConflictException($"Robot {robot.Code} is offline.", "robot_offline");
        }

        await SendAsync(robot, RobotCommandType.RESUME, RobotCommandTypes.Resume, new { }, cancellationToken);

        // Optimistic: the robot answers within one telemetry period; a refused RESUME sets it back to held.
        await db.Robots.Where(r => r.Id == robotId).ExecuteUpdateAsync(
            s => s.SetProperty(r => r.MotionHeld, false).SetProperty(r => r.MotionHoldChangedAt, clock.GetUtcNow()),
            cancellationToken);
        if (robot.MotionHeld)
        {
            db.ChangeTracker.Clear();
            await RobotStateJournal.WriteAsync(db, robotId, robot.Status, "motion_released", RobotStateEventSource.OPERATOR, cancellationToken);
        }
        return await GetStopStateAsync(robotId, cancellationToken);
    }

    public async Task<StopStateResponse> GetStopStateAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        var stop = await db.RobotCommands.AsNoTracking()
            .Where(c => c.RobotId == robotId && c.Type == RobotCommandType.STOP)
            .OrderByDescending(c => c.IssuedAt)
            .FirstOrDefaultAsync(cancellationToken);

        if (stop is null)
        {
            return new StopStateResponse(robotId, StopStates.None, robot.MotionHeld, null, null, null, null, null, null, null);
        }

        var state = StateOf(stop, robot.IsOnline, clock.GetUtcNow());
        string? mode = null;
        try
        {
            mode = JsonSerializer.Deserialize<StopCommandPayload>(stop.PayloadJson, JsonOptions)?.Mode;
        }
        catch (JsonException)
        {
        }

        return new StopStateResponse(
            robotId, state, robot.MotionHeld, stop.Id, mode, stop.Status.ToString(), stop.Outcome, stop.ErrorCode ?? stop.RejectReasonCode,
            stop.IssuedAt, stop.CompletedAt);
    }

    /// <summary>Pure mapping, unit tested: a stop counts as verified only when the robot reported SUCCEEDED.</summary>
    /// <remarks>FLT-02: accepted but no result for too long is not "still stopping": nobody knows, so it says UNKNOWN.</remarks>
    public static string StateOf(RobotCommand stop, bool robotOnline, DateTimeOffset? now = null) => stop.Status switch
    {
        RobotCommandStatus.COMPLETED when stop.Outcome == "SUCCEEDED" => StopStates.StoppedVerified,
        RobotCommandStatus.REJECTED => StopStates.Rejected,
        RobotCommandStatus.SENT when robotOnline => StopStates.Requested,
        RobotCommandStatus.ACKED or RobotCommandStatus.RUNNING
            when robotOnline && (now is not { } at || at - (stop.AckedAt ?? stop.IssuedAt) <= RobotCommandCatalog.StopVerifyTimeout) => StopStates.Accepted,
        _ => StopStates.Unknown
    };

    // ------------------------------------------------------------------ manual-drive lease (RB-04)

    public async Task<ManualLeaseResponse> AcquireLeaseAsync(
        Guid robotId, AcquireLeaseRequest request, CancellationToken cancellationToken)
    {
        var me = currentUser.AccountId ?? throw new AppException("Sign in first.", 401, "unauthenticated");
        var now = clock.GetUtcNow();
        var robot = await LoadAsync(robotId, cancellationToken);
        if (request.Sequenced && manualDrive?.Value.EnableSequencedLease != true)
            throw new ConflictException("Sequenced manual drive is unavailable on this deployment.", "manual_sequence_unavailable");

        await EnsureNoOperatorPausedJobAsync(robot.Id, cancellationToken);
        if (!robot.IsEnabled) throw new ConflictException($"Robot {robot.Code} is disabled.", "robot_disabled");
        if (!robot.IsOnline) throw new ConflictException($"Robot {robot.Code} is offline.", "robot_offline");

        var heldByOther = robot.HasActiveManualLease(now) && robot.ManualLeaseHolderId != me;
        if (heldByOther && !request.Takeover)
        {
            throw new ConflictException(
                $"{robot.ManualLeaseHolderName} is driving {robot.Code} until {robot.ManualLeaseUntil:HH:mm:ss}.",
                "manual_lease_held");
        }

        if (heldByOther && (!IsAdmin() || string.IsNullOrWhiteSpace(request.Reason)))
        {
            throw new AppException("Only an administrator may take over a lease, and must give a reason.", 403, "manual_takeover_forbidden");
        }

        // AUTO and manual never share the wheels: no lease while a job command drives the robot, unless it is held.
        if (robot.CurrentCommandId is not null && !robot.MotionHeld)
        {
            throw new ConflictException(
                $"Robot {robot.Code} is executing a command; stop it first.",
                "robot_busy");
        }

        var first = !robot.HasActiveManualLease(now) || robot.ManualLeaseHolderId != me;
        var previousLeaseId = robot.ManualLeaseId;
        if (request.LeaseId is not null && (first || request.LeaseId != previousLeaseId || !request.Sequenced))
            throw new ConflictException("This manual-drive lease has changed or expired.", "manual_lease_changed");
        if (!first && (request.Sequenced != (previousLeaseId is not null) || request.LeaseId != previousLeaseId))
            throw new ConflictException("A manual-drive controller is already using this lease.", "manual_lease_held");

        var leaseId = request.Sequenced ? first ? Guid.NewGuid() : previousLeaseId : null;
        var until = now + LeaseDuration;
        var previousHolder = robot.ManualLeaseHolderId;
        var name = currentUser.Username;

        // Conditional update: two operators acquiring at once cannot both win.
        var updated = await db.Robots
            .Where(r => r.Id == robotId
                        && (r.ManualLeaseHolderId == null || r.ManualLeaseUntil <= now || r.ManualLeaseHolderId == me
                            || (request.Takeover && r.ManualLeaseHolderId == previousHolder))
                        && r.ManualLeaseId == previousLeaseId && r.ManualLeaseUntil == robot.ManualLeaseUntil)
            .ExecuteUpdateAsync(
                s => s.SetProperty(r => r.ManualLeaseHolderId, me)
                    .SetProperty(r => r.ManualLeaseHolderName, name)
                    .SetProperty(r => r.ManualLeaseUntil, until)
                    .SetProperty(r => r.ManualLeaseId, leaseId)
                    .SetProperty(r => r.ManualLeaseLastSequence, r => first ? null : r.ManualLeaseLastSequence),
                cancellationToken);
        if (updated == 0)
        {
            throw new ConflictException("Someone else took the lease a moment ago.", "manual_lease_held");
        }

        if (first)
        {
            await audit.RecordAsync(
                new AuditEntry(
                    heldByOther ? "robot.manual_lease_taken_over" : "robot.manual_lease_granted",
                    "ROBOT",
                    robotId,
                    Before: new Dictionary<string, object?> { ["holderId"] = previousHolder },
                    After: new Dictionary<string, object?> { ["holderId"] = me, ["until"] = until },
                    Reason: request.Reason),
                cancellationToken);
        }

        return new ManualLeaseResponse(robotId, true, me, name, until, true, leaseId, request.Sequenced, now);
    }

    private async Task EnsureNoOperatorPausedJobAsync(Guid robotId, CancellationToken cancellationToken)
    {
        if (manualDrive?.Value.AllowMotionWhileJobPaused == true)
            return;
        if (work is not null && await work.HasOperatorPausedJobAsync(robotId, cancellationToken))
            throw new ConflictException("This robot has an operator-paused Job. Resume the Job to release the hold.", "job_paused_robot_held");
    }

    public async Task ReleaseLeaseAsync(Guid robotId, CancellationToken cancellationToken, Guid? leaseId = null)
    {
        var me = currentUser.AccountId;
        var robot = await LoadAsync(robotId, cancellationToken);
        if (robot.ManualLeaseHolderId is null)
        {
            return;
        }

        if (robot.ManualLeaseHolderId != me && !IsAdmin())
        {
            throw new AppException("Only the lease holder or an administrator can release it.", 403, "manual_lease_not_yours");
        }

        if ((leaseId is not null && leaseId != robot.ManualLeaseId)
            || (robot.ManualLeaseId is not null && leaseId is null && !IsAdmin()))
            throw new ConflictException("This manual-drive lease has changed or expired.", "manual_lease_changed");

        var released = await db.Robots.Where(r => r.Id == robotId && r.ManualLeaseId == robot.ManualLeaseId
            && r.ManualLeaseHolderId == robot.ManualLeaseHolderId && r.ManualLeaseUntil == robot.ManualLeaseUntil).ExecuteUpdateAsync(
            s => s.SetProperty(r => r.ManualLeaseHolderId, (Guid?)null)
                .SetProperty(r => r.ManualLeaseHolderName, (string?)null)
                .SetProperty(r => r.ManualLeaseUntil, (DateTimeOffset?)null)
                .SetProperty(r => r.ManualLeaseId, (Guid?)null)
                .SetProperty(r => r.ManualLeaseLastSequence, (long?)null),
            cancellationToken);
        if (released == 0)
            throw new ConflictException("This manual-drive lease has changed or expired.", "manual_lease_changed");
        await audit.RecordAsync(
            new AuditEntry("robot.manual_lease_released", "ROBOT", robotId,
                Before: new Dictionary<string, object?> { ["holderId"] = robot.ManualLeaseHolderId }),
            cancellationToken);
    }

    public async Task<ManualLeaseResponse> GetLeaseAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var robot = await db.Robots.AsNoTracking().FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken)
            ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        var active = robot.HasActiveManualLease(clock.GetUtcNow());
        return new ManualLeaseResponse(
            robotId,
            active,
            active ? robot.ManualLeaseHolderId : null,
            active ? robot.ManualLeaseHolderName : null,
            active ? robot.ManualLeaseUntil : null,
            active && robot.ManualLeaseHolderId == currentUser.AccountId,
            Sequenced: active && robot.ManualLeaseId is not null, ServerTime: clock.GetUtcNow());
    }

    // ------------------------------------------------------------------ maintenance (RB-08)

    public async Task<MaintenanceRecordResponse> StartMaintenanceAsync(Guid robotId, string reason, CancellationToken cancellationToken)
    {
        var robot = await LoadAsync(robotId, cancellationToken);
        if (robot.Status == RobotStatus.MAINTENANCE)
        {
            throw new ConflictException($"Robot {robot.Code} is already in maintenance.", "robot_in_maintenance");
        }

        if (robot.CurrentCommandId is not null || (work is null && robot.Status is RobotStatus.RESERVED or RobotStatus.EXECUTING))
        {
            throw new ConflictException($"Robot {robot.Code} is working on a job; finish or cancel it first.", "robot_busy");
        }

        // Waiting at a stop for a person holds a job without a command.
        if (work is not null && await work.HasActiveJobAsync(robotId, cancellationToken))
        {
            throw new ConflictException($"Robot {robot.Code} still holds a job; finish, cancel or move that job first.", "robot_has_active_job");
        }

        var now = clock.GetUtcNow();
        var record = new MaintenanceRecord
        {
            Id = Guid.NewGuid(),
            RobotId = robotId,
            Reason = Trim(reason, 500) ?? "maintenance",
            StartedBy = currentUser.AccountId,
            StartedByName = currentUser.Username,
            StartedAt = now
        };
        var before = robot.Status;
        robot.Status = RobotStatus.MAINTENANCE;
        robot.MaintenanceReason = record.Reason;
        robot.MaintenanceSince = now;
        robot.UpdatedAt = now;
        db.MaintenanceRecords.Add(record);
        // The session has its MAINTENANCE ticket: repair actions are logged on it until the robot returns to service.
        if (tickets is not null) await tickets.OpenForMaintenanceAsync(robot, record, cancellationToken);
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await db.SaveChangesAsync(cancellationToken);
                break;
            }
            catch (DbUpdateConcurrencyException) when (attempt < 5)
            {
                // Telemetry wrote the robot row meanwhile (as in CompleteMaintenanceAsync): read it again, apply again.
                await db.Entry(robot).ReloadAsync(cancellationToken);
                robot.Status = RobotStatus.MAINTENANCE;
                robot.MaintenanceReason = record.Reason;
                robot.MaintenanceSince = now;
                robot.UpdatedAt = now;
            }
        }

        await audit.RecordAsync(
            new AuditEntry("robot.maintenance_started", "ROBOT", robotId,
                Before: new Dictionary<string, object?> { ["status"] = before.ToString() },
                After: new Dictionary<string, object?> { ["status"] = robot.Status.ToString() },
                Reason: record.Reason),
            cancellationToken);
        return ToResponse(record);
    }

    /// <summary>Back in service only when every check passed; the robot returns AVAILABLE (or OFFLINE if not connected).</summary>
    public async Task<MaintenanceRecordResponse> CompleteMaintenanceAsync(
        Guid robotId,
        MaintenanceChecklist checklist,
        CancellationToken cancellationToken)
    {
        var robot = await LoadAsync(robotId, cancellationToken);
        if (robot.Status != RobotStatus.MAINTENANCE)
        {
            throw new ConflictException($"Robot {robot.Code} is not in maintenance.", "robot_not_in_maintenance");
        }

        var failed = new List<string>();
        if (!checklist.SensorsOk) failed.Add("sensors");
        if (!checklist.LocalizationOk) failed.Add("localization");
        if (!checklist.StopTestOk) failed.Add("stop test");
        if (!checklist.TrafficClear) failed.Add("traffic clear");
        if (failed.Count > 0)
        {
            throw new DomainValidationException(
                $"The robot cannot return to service: {string.Join(", ", failed)} not confirmed.",
                "maintenance_checklist_failed");
        }

        // It still reports a fault (a broken drive; Fault Injection Lab PR-01 still on): back in service it would refuse
        // every drive it is sent (2026-12-04).
        if (robot.IsOnline && !string.IsNullOrWhiteSpace(robot.ErrorCode))
        {
            throw new ConflictException(
                $"Robot {robot.Code} still reports {robot.ErrorCode}: repair it before it returns to service.",
                "robot_faulted");
        }

        var now = clock.GetUtcNow();
        var record = await db.MaintenanceRecords
            .Where(m => m.RobotId == robotId && m.CompletedAt == null)
            .OrderByDescending(m => m.StartedAt)
            .FirstOrDefaultAsync(cancellationToken)
            ?? new MaintenanceRecord { Id = Guid.NewGuid(), RobotId = robotId, Reason = robot.MaintenanceReason ?? "maintenance", StartedAt = robot.MaintenanceSince ?? now };
        if (db.Entry(record).State == EntityState.Detached)
        {
            db.MaintenanceRecords.Add(record);
        }

        record.CompletedAt = now;
        record.CompletedBy = currentUser.AccountId;
        record.CompletedByName = currentUser.Username;
        record.ChecklistJson = JsonSerializer.Serialize(checklist with { Notes = null }, JsonOptions);
        record.Notes = Trim(checklist.Notes, 2000);

        if (tickets is not null)
        {
            await tickets.CloseForMaintenanceAsync(robot, record,
            [
                new("Sensors checked", checklist.SensorsOk),
                new("Localization checked", checklist.LocalizationOk),
                new("Stop test passed", checklist.StopTestOk),
                new("Traffic area clear", checklist.TrafficClear)
            ], record.Notes, cancellationToken);
        }

        var hasAssignedJob = work is not null && await work.HasAssignedJobAsync(robotId, cancellationToken);
        for (var attempt = 1; ; attempt++)
        {
            robot.Status = !robot.IsOnline
                ? RobotStatus.OFFLINE
                : (hasAssignedJob ? RobotStatus.EXECUTING : RobotStatus.AVAILABLE);
            robot.MaintenanceReason = null;
            robot.MaintenanceSince = null;
            robot.UpdatedAt = now;
            try
            {
                await db.SaveChangesAsync(cancellationToken);
                break;
            }
            catch (DbUpdateConcurrencyException) when (attempt < 5)
            {
                // Telemetry (1-2 Hz) wrote the robot row while the tickets were closed (lab 2026-12-01: 500 on every
                // try). Read the robot again and apply the return to service on top; the maintenance record is kept.
                await db.Entry(robot).ReloadAsync(cancellationToken);
            }
        }

        await audit.RecordAsync(
            new AuditEntry("robot.maintenance_completed", "ROBOT", robotId,
                Before: new Dictionary<string, object?> { ["status"] = RobotStatus.MAINTENANCE.ToString() },
                After: new Dictionary<string, object?> { ["status"] = robot.Status.ToString(), ["checklist"] = checklist }),
            cancellationToken);
        return ToResponse(record);
    }

    public async Task<IReadOnlyList<MaintenanceRecordResponse>> MaintenanceHistoryAsync(Guid robotId, CancellationToken cancellationToken) =>
        (await db.MaintenanceRecords.AsNoTracking()
            .Where(m => m.RobotId == robotId)
            .OrderByDescending(m => m.StartedAt)
            .Take(50)
            .ToListAsync(cancellationToken))
        .Select(ToResponse)
        .ToList();

    // ------------------------------------------------------------------ system actions (RB-09)

    /// <summary>
    /// RESTART_STACK / REBOOT / SHUTDOWN. Two-step: the caller must type the robot code back. Only when the robot
    /// announced the action, is held (stopped) and has no job. There is no remote power-on: that needs its own circuit.
    /// </summary>
    public async Task<Guid> SystemActionAsync(Guid robotId, string action, string? confirmRobotCode, CancellationToken cancellationToken)
    {
        if (!SystemActionPayload.All.Contains(action))
        {
            throw new DomainValidationException($"Action must be one of {string.Join(", ", SystemActionPayload.All)}.", "system_action_unknown");
        }

        var robot = await LoadAsync(robotId, cancellationToken);
        if (SystemActionPayload.Disruptive.Contains(action)
            && !string.Equals(confirmRobotCode?.Trim(), robot.Code, StringComparison.Ordinal))
        {
            throw new DomainValidationException($"Type the robot code {robot.Code} to confirm.", "system_action_not_confirmed");
        }

        if (!robot.IsOnline) throw new ConflictException($"Robot {robot.Code} is offline.", "robot_offline");
        if (!robot.Supports(action))
        {
            throw new ConflictException($"Robot {robot.Code} does not support {action}.", "robot_capability_unsupported");
        }

        if (!robot.MotionHeld)
        {
            throw new ConflictException($"Stop robot {robot.Code} first (it must hold motion).", "robot_not_stopped");
        }

        if (robot.Status is RobotStatus.RESERVED or RobotStatus.EXECUTING || robot.CurrentCommandId is not null)
        {
            throw new ConflictException($"Robot {robot.Code} is working on a job.", "robot_busy");
        }

        return await SendAsync(robot, RobotCommandType.SYSTEM_ACTION, RobotCommandTypes.SystemAction,
            new SystemActionPayload { Action = action }, cancellationToken);
    }

    // ------------------------------------------------------------------ localize

    /// <summary>
    /// An operator says the robot stands on this endpoint: the robot sets its pose estimate there (/initialpose).
    /// The pose comes from the endpoint in the database, on the robot's own map. Refused while the robot runs a command,
    /// because moving its belief under a running goal would send it somewhere else; the robot checks that too.
    /// </summary>
    public async Task<Guid> LocalizeAsync(Guid robotId, Guid endpointId, CancellationToken cancellationToken)
    {
        if (navigation is null)
        {
            throw new AppException("Localize is not available.", 503, "localize_unavailable");
        }

        var robot = await LoadAsync(robotId, cancellationToken);
        if (!robot.IsOnline) throw new ConflictException($"Robot {robot.Code} is offline.", "robot_offline");
        if (robot.CurrentCommandId is not null)
        {
            throw new ConflictException($"Robot {robot.Code} is running a command ({robot.CurrentCommandId}); cancel or stop it first.", "robot_busy");
        }

        var pose = await navigation.GetEndpointPoseAsync(endpointId, cancellationToken)
            ?? throw new NotFoundException($"Endpoint '{endpointId}' was not found.", "endpoint_not_found");
        if (pose.MapVersionId != robot.CurrentMapVersionId)
        {
            throw new DomainValidationException(
                $"That endpoint is on another map than robot {robot.Code}.", "endpoint_not_on_robot_map");
        }

        return await SendAsync(robot, RobotCommandType.LOCALIZE, RobotCommandTypes.Localize,
            new { x = pose.X, y = pose.Y, yaw = pose.Yaw, frameId = "map", endpointCode = pose.Code }, cancellationToken);
    }

    // ------------------------------------------------------------------ step back

    /// <summary>Shortest and longest step back a robot is sent (m).</summary>
    public const double StepBackMinMeters = 0.05;
    public const double StepBackMaxMeters = 0.50;

    /// <summary>Reverse speed of a step back (m/s): slow, the rear has no bumper.</summary>
    public const double StepBackSpeedMps = 0.12; // lab 2026-11-30: part faster (was 0.08; the robot accepts up to 0.15, rear LiDAR guard unchanged)

    /// <summary>The largest turn after a step back (the robot's guarded spin checks the floor around it).</summary>
    public const double StepBackMaxTurnRadians = 1.2;

    /// <summary>The longest reverse after the turn (thenBackM): a sideways shift out of the other robot's way.</summary>
    public const double StepBackMaxThenMeters = 0.40;

    /// <summary>
    /// STEP_BACK: the robot backs straight off <paramref name="distanceMeters"/> along its heading, slowly. Traffic grants
    /// the reverse line like any plan (the robot proposes it under this command), and the robot's recovery guard checks
    /// the floor behind it. Refused while the robot holds motion (STOP), is offline or runs another command.
    /// </summary>
    public async Task<Guid> StepBackAsync(
        Guid robotId, double distanceMeters, string? reason, CancellationToken cancellationToken, bool allowWhileCommand = false,
        double turnRadians = 0, double thenBackMeters = 0)
    {
        var robot = await LoadAsync(robotId, cancellationToken);
        if (!robot.IsOnline) throw new ConflictException($"Robot {robot.Code} is offline.", "robot_offline");
        if (robot.MotionHeld) throw new ConflictException($"Robot {robot.Code} holds motion (STOP); resume it first.", "robot_motion_held");
        if (!allowWhileCommand && robot.CurrentCommandId is not null)
        {
            throw new ConflictException($"Robot {robot.Code} is running a command; cancel it first.", "robot_busy");
        }

        if (!double.IsFinite(distanceMeters) || distanceMeters < StepBackMinMeters || distanceMeters > StepBackMaxMeters)
        {
            throw new DomainValidationException(
                FormattableString.Invariant($"Step back {StepBackMinMeters:F2}-{StepBackMaxMeters:F2} m."), "step_back_distance_invalid");
        }

        if (!double.IsFinite(turnRadians) || Math.Abs(turnRadians) > StepBackMaxTurnRadians)
        {
            throw new DomainValidationException(
                FormattableString.Invariant($"Turn at most {StepBackMaxTurnRadians:F1} rad after stepping back."), "step_back_turn_invalid");
        }

        if (!double.IsFinite(thenBackMeters) || thenBackMeters < 0 || thenBackMeters > StepBackMaxThenMeters)
        {
            throw new DomainValidationException(
                FormattableString.Invariant($"Back on at most {StepBackMaxThenMeters:F2} m after the turn."), "step_back_then_invalid");
        }

        object payload = Math.Abs(turnRadians) < 1e-3
            ? new { distanceM = Math.Round(distanceMeters, 3), speedMps = StepBackSpeedMps, reason = reason ?? "operator" }
            : thenBackMeters < 1e-3
                ? new { distanceM = Math.Round(distanceMeters, 3), speedMps = StepBackSpeedMps, reason = reason ?? "operator", turnRad = Math.Round(turnRadians, 3) }
                : (object)new
                {
                    distanceM = Math.Round(distanceMeters, 3), speedMps = StepBackSpeedMps, reason = reason ?? "operator",
                    turnRad = Math.Round(turnRadians, 3), thenBackM = Math.Round(thenBackMeters, 3)
                };
        return await SendAsync(robot, RobotCommandType.STEP_BACK, RobotCommandTypes.StepBack, payload, cancellationToken);
    }

    /// <summary>
    /// NOTIFY: one catalog announcement, linked to its JobStep. No motion and no custody change, so a robot that holds
    /// motion (STOP) may still speak; offline robots get nothing (the step is skipped with a warning).
    /// </summary>
    public async Task<Guid> NotifyAsync(NotifyCommandRequest request, CancellationToken cancellationToken)
    {
        var robot = await LoadAsync(request.RobotId, cancellationToken);
        if (!robot.IsOnline) throw new ConflictException($"Robot {robot.Code} is offline.", "robot_offline");
        if (string.IsNullOrWhiteSpace(request.Purpose) || string.IsNullOrWhiteSpace(request.CatalogVersion))
        {
            throw new DomainValidationException("NOTIFY needs a purpose and a catalog version.", "notify_payload_invalid");
        }

        var payload = new
        {
            jobId = request.JobId,
            jobStepId = request.JobStepId,
            purpose = request.Purpose,
            text = request.Text,
            locale = request.Locale,
            catalogVersion = request.CatalogVersion,
            executionAttempt = request.ExecutionAttempt,
            timeoutMs = Math.Clamp(request.TimeoutMs, 1_000, 60_000)
        };
        return await SendAsync(robot, RobotCommandType.NOTIFY, RobotCommandTypes.Notify, payload, cancellationToken, request.JobStepId);
    }

    /// <summary>Longest manual rescue the robot keeps on by itself (it ends it on its own after this, the deadman stops it anyway).</summary>
    public const int ManualRescueMaxSeconds = 900;

    /// <summary>
    /// MANUAL_RESCUE on / off. On: the robot cancels its goal, refuses new NAVIGATE / STEP_BACK and takes teleop with Drive
    /// Assist forced on (the LiDAR corridor stops it short of anything), the authority gate held open for it; a STOP still
    /// wins. Off: back under traffic control. No motion by itself and no custody change.
    /// </summary>
    public async Task<Guid> ManualRescueAsync(Guid robotId, bool active, string? reason, CancellationToken cancellationToken)
    {
        var robot = await LoadAsync(robotId, cancellationToken);
        if (!robot.IsOnline) throw new ConflictException($"Robot {robot.Code} is offline.", "robot_offline");
        var payload = new { active, reason = Trim(reason, 300), maxSeconds = ManualRescueMaxSeconds };
        return await SendAsync(robot, RobotCommandType.MANUAL_RESCUE, RobotCommandTypes.ManualRescue, payload, cancellationToken);
    }

    // ------------------------------------------------------------------ helpers

    private async Task<Guid> SendAsync(
        Robot robot, RobotCommandType type, string wireType, object payload, CancellationToken cancellationToken, Guid? jobStepId = null)
    {
        var now = clock.GetUtcNow();
        var commandId = Guid.NewGuid();
        var command = RobotCommand.CreateControl(robot.Id, commandId, type, JsonSerializer.Serialize(payload, JsonOptions), now);
        command.JobStepId = jobStepId;
        db.RobotCommands.Add(command);
        await db.SaveChangesAsync(cancellationToken);

        await db.PublishAndStampAsync(
            publisher,
            new RobotCommandMessage
            {
                SchemaVersion = 1,
                MessageId = Guid.NewGuid(),
                CommandId = commandId,
                RobotCode = robot.Code,
                Type = wireType,
                IssuedAt = now,
                Payload = JsonSerializer.SerializeToElement(payload, JsonOptions)
            },
            robot.Id,
            releasesRobot: false,
            cancellationToken);

        await events.PublishAsync(
            new RobotCommandLifecycleChanged(
                command.Id, robot.Id, robot.Code, command.Type.ToString(), command.Status.ToString(),
                command.JobAssignmentId, command.JobStepId, null, null, RobotCommandLifecycleChanged.Phases.Issued),
            cancellationToken);
        return commandId;
    }

    /// <summary>A control command (not tied to a Job) to a robot, for other features of this module (map building).</summary>
    internal Task<Guid> SendControlAsync(Robot robot, RobotCommandType type, string wireType, object payload, CancellationToken cancellationToken) =>
        SendAsync(robot, type, wireType, payload, cancellationToken);

    internal Task<Robot> LoadRobotAsync(Guid robotId, CancellationToken cancellationToken) => LoadAsync(robotId, cancellationToken);

    private async Task<Robot> LoadAsync(Guid robotId, CancellationToken cancellationToken)
    {
        var robot = await db.Robots.FirstOrDefaultAsync(r => r.Id == robotId, cancellationToken)
                    ?? throw new NotFoundException($"Robot '{robotId}' was not found.", "robot_not_found");
        // Already tracked by this scope (a retry loop: payload recovery LOCALIZE after STOP), EF hands back the values of
        // the first read: the robot kept "running" the command it had let go of seconds before, every LOCALIZE answered
        // robot_busy for the whole retry window (sim PR2 2026-12-01). Unchanged entities are read again.
        if (db.Entry(robot).State == EntityState.Unchanged)
        {
            await db.Entry(robot).ReloadAsync(cancellationToken);
        }

        return robot;
    }

    private bool IsAdmin() => (httpContextAccessor.HttpContext?.User ?? new ClaimsPrincipal()).IsIn(AppRoles.Admin);

    private static string? Trim(string? value, int max) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim() is var t && t.Length > max ? t[..max] : value.Trim();

    private static MaintenanceRecordResponse ToResponse(MaintenanceRecord m) =>
        new(m.Id, m.Reason, m.StartedByName, m.StartedAt, m.CompletedByName, m.CompletedAt, m.ChecklistJson, m.Notes);
}
