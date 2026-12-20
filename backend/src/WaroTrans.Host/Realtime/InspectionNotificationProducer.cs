using Microsoft.AspNetCore.SignalR;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.Host.Hubs;
using WaroTrans.Operations.Contracts;
using WaroTrans.Operations.Enums;
using WaroTrans.Transportation.IntegrationEvents;

namespace WaroTrans.Host.Realtime;

/// <summary>
/// A container held at the quality inspection: the staff of the warehouse hear what they have to do there, the
/// Administrators what they have to decide and what waits too long. Each step resolves the notice of the step before.
/// Live pages get "transportRequestUpdated" with kind "inspection".
/// </summary>
public sealed class InspectionNotificationProducer(
    INotificationService notifications,
    IHubContext<NotificationsHub> hub,
    ILogger<InspectionNotificationProducer> logger) : IIntegrationEventHandler<InspectionCaseChanged>
{
    public const string Entity = "INSPECTION";

    private static readonly string[] Waiting =
    [
        InspectionCaseEvents.Opened, InspectionCaseEvents.ApprovalNeeded, InspectionCaseEvents.Rejected,
        InspectionCaseEvents.Cleared, InspectionCaseEvents.TripCancelled, InspectionCaseEvents.Overdue
    ];

    public async Task HandleAsync(InspectionCaseChanged e, CancellationToken cancellationToken = default)
    {
        try
        {
            await hub.Clients.Group(RealtimeGroups.Jobs).SendAsync(
                "transportRequestUpdated",
                new { transportRequestId = e.RequestId, kind = "inspection", e.RequestCode, e.CaseId, e.CaseStatus, e.ContainerId, e.OccurredAt },
                cancellationToken);

            var box = e.Barcode ?? "A container";
            var at = e.EndpointCode is null ? "the quality inspection" : e.EndpointCode;
            var floor = new NotificationAudience([AppRoles.Admin, AppRoles.Staff], WarehouseId: e.WarehouseId);
            var reporter = e.ReportedBy is { } person
                ? NotificationAudience.Person(person)
                : new NotificationAudience([AppRoles.Staff], WarehouseId: e.WarehouseId);
            var note = string.IsNullOrWhiteSpace(e.Note) ? null : $"Note: {e.Note.Trim()}";

            // One sentence per line: the web and the app translate each line on its own (notificationText.ts).
            (NotificationType Type, string Title, NotificationAudience Audience, string?[] Lines)? draft = e.Kind switch
            {
                InspectionCaseEvents.Opened => (NotificationType.WARNING, $"{box} failed the quality inspection", floor,
                    [$"Problem: {string.Join(", ", e.Defects)}.", $"It is held at {at} (request {e.RequestCode}).",
                        "Deal with the goods there and file the report with photos.", note]),
                InspectionCaseEvents.ApprovalNeeded => (NotificationType.ALERT, $"Approve the inspection report of {box}", NotificationAudience.Admins,
                    [$"The report says {e.Disposition}: the goods leave the stock (request {e.RequestCode}).", "Approve it or send it back.", note]),
                InspectionCaseEvents.Rejected => (NotificationType.ASSIGNMENT, $"The inspection report of {box} was sent back", reporter,
                    [$"Look at the goods again at {at} and file a new report.", note]),
                // Whoever filed the report knows; after an approval they hear that they can go on.
                InspectionCaseEvents.Cleared when e.ActorId != e.ReportedBy => (NotificationType.INFO, $"{box} may leave the inspection", reporter,
                    [$"The report was accepted. Carry it to a shelf or ask for a robot at {at}."]),
                InspectionCaseEvents.TripCancelled => (NotificationType.WARNING, $"{box} still waits at the inspection", floor,
                    ["The robot trip ended before it was loaded. Carry it to a shelf or ask for a robot again."]),
                InspectionCaseEvents.Overdue => (NotificationType.WARNING, $"{box} has waited long at the inspection", NotificationAudience.Admins,
                    [$"It has been at {at} for {e.Note} min with nobody moving it on (request {e.RequestCode})."]),
                _ => null
            };

            if (draft is { } d)
            {
                await notifications.PublishAsync(
                    new NotificationDraft(d.Type, $"INSPECTION_{e.Kind}", d.Title, string.Join('\n', d.Lines.Where(l => l is not null)), Entity, e.CaseId, Key(e.CaseId, e.Kind),
                        OncePerSituation: true, Audience: d.Audience),
                    cancellationToken);
            }

            // What waited for the step before is done; a reminder changes no step.
            if (e.Kind == InspectionCaseEvents.Overdue) return;
            foreach (var kind in Waiting.Where(k => k != e.Kind))
                await notifications.ResolveAsync(Key(e.CaseId, kind), cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogError(exception, "Inspection notification for case {CaseId} ({Kind}) not sent", e.CaseId, e.Kind);
        }
    }

    private static string Key(Guid caseId, string kind) => $"inspection:{caseId}:{kind}";
}
