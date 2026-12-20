using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Transportation.Persistence;
using WaroTrans.WorkflowExecution.Contracts;

namespace WaroTrans.Transportation.IntegrationEventHandlers;

/// <summary>
/// Links the issue to its inspection case at once, so the photos can be sent right after the result. The background tick
/// of the cases links it when this event was missed.
/// </summary>
public sealed class InspectionIssueFiledHandler(TransportationDbContext db) : IIntegrationEventHandler<InspectionIssueFiled>
{
    public Task HandleAsync(InspectionIssueFiled integrationEvent, CancellationToken cancellationToken = default) =>
        db.InspectionCases
            .Where(c => c.JobId == integrationEvent.JobId && c.ContainerId == integrationEvent.ContainerId && c.IssueId == null)
            .ExecuteUpdateAsync(set => set.SetProperty(c => c.IssueId, integrationEvent.IssueId), cancellationToken);
}
