using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Navigation.Contracts;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Execution;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Services;

namespace WaroTrans.WorkflowExecution.Features.JobRecovery;

/// <summary>One recovery case in the overview: where it stands, who is in charge, where the cargo is, why it waits.</summary>
public sealed record RecoveryCaseRow(
    Guid CaseId,
    Guid JobId,
    string JobNo,
    string Status,
    string? Phase,
    string Step,
    string Priority,
    int TripNo,
    string? FailedRobot,
    string? RescueRobot,
    string? TransferPoint,
    Guid? TechnicianId,
    Guid? OperatorId,
    Guid? PendingOperatorId,
    IReadOnlyDictionary<string, int> CargoByHolder,
    int Containers,
    string? WaitingReason,
    DateTimeOffset? WaitingSince,
    string? ExceptionKind,
    string? EscalationReason,
    DateTimeOffset? EscalatedAt,
    string? Decision,
    bool NeedsIntervention,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ResolvedAt,
    IReadOnlyDictionary<Guid, string> Names);

/// <summary>One line of a case's history: a step, an assignment, a decision, a custody change or a dispatch.</summary>
public sealed record RecoveryHistoryLine(
    DateTimeOffset At, string Source, string Kind, Guid? ActorId, string? ActorName, string? ActorRole, string? Detail);

/// <summary>A person who can be put in charge of a recovery.</summary>
public sealed record RecoveryPerson(Guid Id, string Name, string Role, IReadOnlyList<Guid> RobotIds);

/// <summary>What the dispatcher would do now: the waiting work in order, and the robot each piece gets.</summary>
public sealed record RecoveryScheduleLine(
    int Rank, Guid JobId, string JobNo, bool Recovery, bool High, double QueueScore, DateTimeOffset Since, string? Robot, string? Why,
    IReadOnlyList<RecoveryScheduleCandidate> Candidates);

public sealed record RecoveryScheduleCandidate(string Robot, bool Eligible, IReadOnlyList<string> Reasons, double? Score);

/// <summary>The Administrators' view of payload recovery: overview, history, schedule and the people to assign.</summary>
public static class RecoveryQueryEndpoints
{
    public static void Map(RouteGroupBuilder group)
    {
        group.MapGet("/recovery/cases", async (
                string? state, Guid? robotId, WorkflowExecutionDbContext db, IFleetModule fleet, INavigationModule navigation,
                JobExecutionEngine engine, ICurrentUser user, IRobotAccessScope robotScope, StaffWarehouseScope warehouseScope,
                IAccountNameLookup names, CancellationToken cancellationToken) =>
            {
                var query = db.JobRecoveryCases.AsNoTracking().Include(c => c.Job).AsQueryable();
                query = (state ?? "open").ToLowerInvariant() switch
                {
                    "closed" => query.Where(c => c.ResolvedAt != null),
                    "all" => query,
                    _ => query.Where(c => c.ResolvedAt == null)
                };
                if (robotId is { } rid) query = query.Where(c => c.FromRobotId == rid || c.ToRobotId == rid);
                var cases = await query.OrderByDescending(c => c.EscalatedAt != null).ThenByDescending(c => c.CreatedAt).Take(200)
                    .ToListAsync(cancellationToken);

                var scope = await robotScope.GetCurrentAsync(cancellationToken);
                var robots = new Dictionary<Guid, string?>();
                var points = new Dictionary<Guid, string?>();
                var rows = new List<RecoveryCaseRow>();
                foreach (var c in cases)
                {
                    if (c.FromRobotId is { } failed && !scope.Allows(failed)) continue;
                    if (user.IsStaff)
                    {
                        try { await warehouseScope.EnsureJobAccessAsync(c.JobId, user, cancellationToken); }
                        catch (AppException) { continue; }
                    }

                    var custody = await engine.RecoveryCustodyAsync(c, cancellationToken);
                    var ids = new[] { c.ClaimedBy, c.PendingOperatorId, c.TechnicianId }.Where(i => i is not null).Select(i => i!.Value).ToList();
                    rows.Add(new RecoveryCaseRow(
                        c.Id, c.JobId, c.Job.JobNo, c.Status, c.Phase, StepOf(c, custody), c.Priority, c.TripNo,
                        await RobotAsync(c.FromRobotId), await RobotAsync(c.ToRobotId ?? c.RescueRobotId), await PointAsync(c.RecoveryEndpointId),
                        c.TechnicianId, c.ClaimedBy, c.PendingOperatorId,
                        custody.Values.GroupBy(v => v.Type).ToDictionary(g => g.Key, g => g.Count()), c.ContainerIds.Count,
                        c.WaitingReason, c.WaitingSince, c.ExceptionKind, c.EscalationReason, c.EscalatedAt,
                        c.Decision, c.ResolvedAt is null && c.ExceptionKind is not null, c.CreatedAt, c.ResolvedAt,
                        await names.GetNamesAsync(ids, cancellationToken)));
                }

                return Results.Ok(new { items = rows });

                async Task<string?> RobotAsync(Guid? id)
                {
                    if (id is not { } key) return null;
                    if (!robots.TryGetValue(key, out var code))
                        robots[key] = code = (await fleet.GetRobotAsync(key, cancellationToken))?.Code;
                    return code;
                }

                async Task<string?> PointAsync(Guid? id)
                {
                    if (id is not { } key) return null;
                    if (!points.TryGetValue(key, out var code))
                        points[key] = code = (await navigation.GetEndpointPoseAsync(key, cancellationToken))?.Code;
                    return code;
                }
            })
            .RequireRoles(AppRoles.Everyone)
            .WithName("ListRecoveryCases")
            .WithSummary("Payload recovery cases: step, people in charge, where the cargo is, why it waits, what needs an administrator")
            .WithTags("Jobs");

        group.MapGet("/recovery/cases/{caseId:guid}/history", async (
                Guid caseId, WorkflowExecutionDbContext db, IFleetModule fleet, IAccountNameLookup names, IRobotAccessScope robotScope,
                CancellationToken cancellationToken) =>
            {
                var recovery = await db.JobRecoveryCases.AsNoTracking().FirstOrDefaultAsync(c => c.Id == caseId, cancellationToken)
                    ?? throw new NotFoundException("Recovery case not found.", "recovery_not_found");
                var scope = await robotScope.GetCurrentAsync(cancellationToken);
                if (recovery.FromRobotId is { } failed && !scope.Allows(failed))
                    throw new AppException("This robot is not assigned to you.", 403, "robot_out_of_scope");

                var events = await db.RecoveryCaseEvents.AsNoTracking().Where(e => e.CaseId == caseId).ToListAsync(cancellationToken);
                var custody = await db.CargoTransferRecords.AsNoTracking().Where(r => r.RecoveryCaseId == caseId).ToListAsync(cancellationToken);
                var discrepancies = await db.RecoveryDiscrepancies.AsNoTracking().Where(d => d.CaseId == caseId).ToListAsync(cancellationToken);
                var people = events.Select(e => e.ActorId).Concat(custody.Select(r => r.ConfirmedBy))
                    .Concat(custody.Where(r => r.ToCustodyType == CustodyTypes.Staff).Select(r => r.ToCustodyId))
                    .Concat(custody.Where(r => r.FromCustodyType == CustodyTypes.Staff).Select(r => r.FromCustodyId))
                    .Where(id => id is not null).Select(id => id!.Value).Distinct().ToList();
                var nameOf = await names.GetNamesAsync(people, cancellationToken);
                var robotIds = custody.SelectMany(r => new[] { r.FromCustodyType == CustodyTypes.Robot ? r.FromCustodyId : null,
                    r.ToCustodyType == CustodyTypes.Robot ? r.ToCustodyId : null }).Where(id => id is not null).Select(id => id!.Value).Distinct();
                var robotCodes = new Dictionary<Guid, string>();
                foreach (var id in robotIds)
                    if (await fleet.GetRobotAsync(id, cancellationToken) is { } r) robotCodes[id] = r.Code;

                string Holder(string type, Guid? id) => type switch
                {
                    CustodyTypes.Robot when id is { } r => robotCodes.GetValueOrDefault(r, "robot"),
                    CustodyTypes.Staff when id is { } s => nameOf.GetValueOrDefault(s, "staff"),
                    _ => type
                };

                var lines = events.Select(e => new RecoveryHistoryLine(e.At, "CASE", e.Kind, e.ActorId,
                        e.ActorId is { } a ? nameOf.GetValueOrDefault(a) : null, e.ActorRole, e.Detail))
                    .Concat(custody.Select(r => new RecoveryHistoryLine(r.ConfirmedAt, "CUSTODY", r.Note ?? "TRANSFER", r.ConfirmedBy,
                        r.ConfirmedBy is { } b ? nameOf.GetValueOrDefault(b) : null, null,
                        $"{r.ContainerId}: {Holder(r.FromCustodyType, r.FromCustodyId)} → {Holder(r.ToCustodyType, r.ToCustodyId)}")))
                    .OrderBy(l => l.At)
                    .ToList();
                return Results.Ok(new { caseId, jobId = recovery.JobId, items = lines, discrepancies });
            })
            .RequireRoles(AppRoles.Admin, AppRoles.Technician)
            .WithName("GetRecoveryCaseHistory")
            .WithSummary("Everything that happened in a recovery: steps, assignments, decisions and every custody change")
            .WithTags("Jobs");

        group.MapGet("/recovery/schedule", async (DispatchPlanner planner, CancellationToken cancellationToken) =>
            {
                var plan = await planner.PlanAsync(cancellationToken: cancellationToken);
                var robotOf = plan.Picks.ToDictionary(p => p.Item.JobId, p => p);
                var lines = plan.Items.Select((item, index) =>
                {
                    var pick = robotOf.GetValueOrDefault(item.JobId);
                    return new RecoveryScheduleLine(index + 1, item.JobId, item.JobNo, item.Recovery, item.HighPriority,
                        double.IsFinite(item.QueueScore) && item.QueueScore < double.MaxValue ? Math.Round(item.QueueScore, 2) : -1,
                        item.Since, pick is null ? null : pick.Plan.Candidates.FirstOrDefault(c => c.RobotId == pick.RobotId)?.RobotCode,
                        pick?.Plan.Explanation.Code ?? item.BlockingReason,
                        item.Candidates.Select(c => new RecoveryScheduleCandidate(c.RobotCode, c.Eligible, c.Reasons, c.Score)).ToList());
                }).ToList();
                return Results.Ok(new { items = lines });
            })
            .RequireRoles(AppRoles.Admin)
            .WithName("GetRecoverySchedule")
            .WithSummary("The dispatcher's order right now: waiting Jobs and recoveries, and the robot each would get")
            .WithTags("Jobs");

        group.MapGet("/recovery/people", async (string? role, IAccountNameLookup names, CancellationToken cancellationToken) =>
            {
                var wanted = string.IsNullOrWhiteSpace(role) ? AppRoles.Staff : role.Trim().ToUpperInvariant();
                if (wanted is not (AppRoles.Staff or AppRoles.Technician))
                    throw new DomainValidationException("Ask for STAFF or TECHNICIAN.", "recovery_people_role_invalid");
                var people = await names.ListByRoleAsync(wanted, cancellationToken);
                return Results.Ok(new { items = people.Select(p => new RecoveryPerson(p.Id, p.Name, p.Role, p.RobotIds)).ToList() });
            })
            .RequireRoles(AppRoles.Admin)
            .WithName("ListRecoveryPeople")
            .WithSummary("Active staff or technicians an administrator may put in charge of a recovery")
            .WithTags("Jobs");
    }

    /// <summary>The step a case is at, in the words of the 7 steps (who acts next).</summary>
    internal static string StepOf(JobRecoveryCase c, IReadOnlyDictionary<Guid, (string Type, Guid? Id)> custody)
    {
        if (c.ResolvedAt is not null) return c.Status == JobRecoveryStatuses.Transferred ? "7_RESUME" : "CLOSED";
        if (c.ExceptionKind is not null) return "ADMIN_DECISION";
        if (c.AssessmentResult is null) return "1_ASSESS";
        if (c.ClaimedBy is null) return "2_CLAIM";
        if (custody.Values.Any(v => v.Type == CustodyTypes.Robot && v.Id == c.FromRobotId)) return "3_UNLOAD";
        if (c.SourceSecuredAt is null) return "4_CARRY";
        if (c.Status == JobRecoveryStatuses.Open) return "5_SYSTEM_PICKS_ROBOT";
        return c.Phase == RecoveryPhases.AwaitingTransfer ? "6_LOAD" : "5_ROBOT_ON_ITS_WAY";
    }
}
