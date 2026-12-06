using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Navigation.Contracts;
using WaroTrans.Operations.Contracts;
using WaroTrans.Operations.Enums;
using WaroTrans.WorkflowExecution.Contracts;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.Host.Realtime;

/// <summary>
/// Payload recovery: every step tells the one person (or role) who acts next, and nobody else. The technician of the
/// robot for the robot side, the operator in charge (else the floor staff of the warehouse) for the cargo, the
/// Administrators for whatever the system cannot decide. Each step resolves the notification of the step before.
/// </summary>
public sealed class RecoveryNotificationProducer(
    INotificationService notifications,
    INavigationModule navigation,
    ILogger<RecoveryNotificationProducer> logger,
    IAccountNameLookup? accounts = null) : IIntegrationEventHandler<RecoveryCaseChanged>
{
    private const string Entity = "RECOVERY";

    /// <summary>Steps that wait for someone: a later step resolves them.</summary>
    private static readonly string[] Waiting =
    [
        RecoveryEventKinds.Opened, RecoveryEventKinds.Assessed, RecoveryEventKinds.Unloaded, RecoveryEventKinds.RescueRequested,
        RecoveryEventKinds.RescuerDispatched, RecoveryEventKinds.RescuerArrived, RecoveryEventKinds.Escalated,
        RecoveryEventKinds.ExceptionRaised, RecoveryEventKinds.DiscrepancyReported, RecoveryEventKinds.OperatorAssigned,
        RecoveryEventKinds.Decided, RecoveryEventKinds.RescuerFailed, RecoveryEventKinds.RobotRecovered, RecoveryEventKinds.Stalled
    ];

    public async Task HandleAsync(RecoveryCaseChanged e, CancellationToken cancellationToken = default)
    {
        try
        {
            var warehouse = e.MapVersionId is { } map ? (await navigation.GetMapVersionAsync(map, cancellationToken))?.WarehouseId : null;
            // The technician in charge; else the technicians the robot is assigned to; nobody has it: the Administrators,
            // so the robot step never waits for no one.
            var technician = e.TechnicianId is { } tech
                ? NotificationAudience.Person(tech)
                : e.FailedRobotId is { } robot && await HasTechnicianAsync(robot, cancellationToken)
                    ? new NotificationAudience([AppRoles.Technician], RobotId: robot)
                    : NotificationAudience.Admins;
            var cargo = e.OperatorId is { } op
                ? NotificationAudience.Person(op)
                : new NotificationAudience([AppRoles.Staff], WarehouseId: warehouse);
            var detail = string.IsNullOrWhiteSpace(e.Detail) ? "" : $" {e.Detail}.";
            // The transfer point by name: staff must know where to bring the cargo (home sim 2026-12-04: "load the rescue
            // robot" said nothing about where it stood).
            var point = e.TransferEndpointId is { } pointId ? (await navigation.GetEndpointPoseAsync(pointId, cancellationToken))?.Code : null;
            var at = point is null ? "the transfer point" : point;

            (NotificationType Type, string Title, string Content, NotificationAudience Audience)? draft = e.Kind switch
            {
                RecoveryEventKinds.Opened => (NotificationType.ALERT, $"🔧 Job {e.JobNo}: assess the failed robot",
                    $"The robot failed with cargo on board. Step 1 (technician): check it and confirm it cannot move.{detail}", technician),
                RecoveryEventKinds.TechnicianAssigned when e.TechnicianId is not null => (NotificationType.ASSIGNMENT,
                    $"🔧 Job {e.JobNo}: you are in charge of the failed robot", "An administrator assigned this robot's recovery to you.", technician),
                RecoveryEventKinds.Assessed => (NotificationType.ASSIGNMENT, $"📦 Job {e.JobNo}: take the cargo off",
                    "Step 2–3 (staff): claim the case and scan every container off the failed robot.", cargo),
                RecoveryEventKinds.Unloaded => (NotificationType.ASSIGNMENT, $"🏋️ Job {e.JobNo}: carry the robot away",
                    $"Step 4 (technician): once all cargo is off, carry the failed robot to a parking or queue point and confirm.{detail}", technician),
                RecoveryEventKinds.RescueRequested => (NotificationType.INFO, $"🤖 Job {e.JobNo}: the system is choosing a robot",
                    "Step 5 (system): a rescue robot and a transfer point are being chosen. Keep the cargo at hand.", cargo),
                RecoveryEventKinds.RescuerDispatched => (NotificationType.INFO,
                    point is null ? $"🤖 Job {e.JobNo}: a robot is on its way" : $"🤖 Job {e.JobNo}: cargo transfer at {point}",
                    $"Step 5: the rescue robot drives to {at}. Bring the cargo there.{detail}", cargo),
                RecoveryEventKinds.RescuerArrived => (NotificationType.ASSIGNMENT,
                    point is null ? $"📦 Job {e.JobNo}: load the rescue robot" : $"📦 Job {e.JobNo}: load the rescue robot at {point}",
                    $"Step 6 (staff): the rescue robot is at {at}. Scan every container onto it and confirm.", cargo),
                RecoveryEventKinds.Transferred => (NotificationType.ASSIGNMENT, $"▶️ Job {e.JobNo}: resume the job",
                    "Step 7 (staff): the cargo is on the rescue robot. Resume the job to deliver it.", cargo),
                RecoveryEventKinds.OperatorAssigned when e.PendingOperatorId is { } next => (NotificationType.ASSIGNMENT,
                    $"🤝 Job {e.JobNo}: take over the cargo", $"An administrator gave you this recovery. Scan the cargo from the current operator to take over.{detail}",
                    NotificationAudience.Person(next)),
                RecoveryEventKinds.OperatorAssigned => (NotificationType.ASSIGNMENT, $"📦 Job {e.JobNo}: you are in charge of the cargo",
                    "An administrator put you in charge of this recovery.", cargo),
                RecoveryEventKinds.Decided => (NotificationType.ASSIGNMENT, $"🧭 Job {e.JobNo}: the administrator decided",
                    $"Carry out the decision:{detail}", cargo),
                RecoveryEventKinds.Escalated or RecoveryEventKinds.ExceptionRaised or RecoveryEventKinds.DiscrepancyReported
                    or RecoveryEventKinds.RescuerFailed or RecoveryEventKinds.RobotRecovered => (NotificationType.ALERT, $"⚠️ Job {e.JobNo}: recovery needs an administrator",
                    $"Decide how this recovery goes on.{detail}", NotificationAudience.Admins),
                // PR-U25: nobody did the next step for a while; whoever's step it is keeps their own reminder.
                RecoveryEventKinds.Stalled => (NotificationType.ALERT, $"⏰ Job {e.JobNo}: recovery stalled",
                    $"Nobody worked on this recovery for a while.{detail} Assign someone or decide.", NotificationAudience.Admins),
                _ => null
            };

            if (draft is { } d)
            {
                await notifications.PublishAsync(new NotificationDraft(d.Type, $"RECOVERY_{e.Kind}", d.Title, d.Content, Entity, e.JobId,
                    $"recovery:{e.CaseId}:{e.Kind}", Audience: d.Audience), cancellationToken);
            }

            // What waited for the step before is done (a STALLED reminder changes no step: nothing is resolved).
            foreach (var kind in Waiting.Where(k => k != e.Kind && e.Kind != RecoveryEventKinds.Stalled))
                await notifications.ResolveAsync($"recovery:{e.CaseId}:{kind}", cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Recovery notification for job {JobNo} ({Kind}) not sent", e.JobNo, e.Kind);
        }
    }

    private async Task<bool> HasTechnicianAsync(Guid robotId, CancellationToken cancellationToken) =>
        accounts is null
        || (await accounts.ListByRoleAsync(AppRoles.Technician, cancellationToken)).Any(t => t.Active && t.RobotIds.Contains(robotId));
}
