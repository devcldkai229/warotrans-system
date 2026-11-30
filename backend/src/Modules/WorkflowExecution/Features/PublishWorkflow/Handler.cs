using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Features.Shared;
using WaroTrans.WorkflowExecution.Persistence;
using WaroTrans.WorkflowExecution.Validation;

namespace WaroTrans.WorkflowExecution.Features.PublishWorkflow;

public sealed class PublishWorkflowHandler(WorkflowExecutionDbContext db, ICurrentUser currentUser, IAuditTrail audit)
{
    public async Task<WorkflowDetailDto> HandleAsync(Guid id, CancellationToken cancellationToken)
    {
        var workflow = await db.Workflows
            .Include(w => w.Tasks)
            .ThenInclude(t => t.Steps)
            .FirstOrDefaultAsync(w => w.Id == id, cancellationToken)
            ?? throw new NotFoundException($"Workflow '{id}' was not found.", "workflow_not_found");

        if (workflow.Status != WorkflowStatus.DRAFT)
        {
            throw new ConflictException("Only DRAFT workflows can be published.", "workflow_not_draft");
        }

        var model = WorkflowMapping.ToDefinitionModel(workflow);
        WorkflowMapping.ThrowIfInvalid(WorkflowDefinitionValidator.ValidateForPublish(model));

        var now = DateTimeOffset.UtcNow;
        workflow.Status = WorkflowStatus.PUBLISHED;
        workflow.PublishedAt = now;
        workflow.PublishedBy = currentUser.AccountId;

        // One PUBLISHED version per code: the versions this one replaces are archived.
        var replaced = await db.Workflows
            .Where(w => w.Code == workflow.Code && w.Id != workflow.Id && w.Status == WorkflowStatus.PUBLISHED)
            .ToListAsync(cancellationToken);
        foreach (var old in replaced)
        {
            old.Status = WorkflowStatus.ARCHIVED;
            old.ArchivedAt = now;
        }

        await db.SaveChangesAsync(cancellationToken);

        await audit.RecordAsync(
            new AuditEntry(
                "workflow.published",
                "WORKFLOW",
                workflow.Id,
                After: new Dictionary<string, object?>
                {
                    ["code"] = workflow.Code,
                    ["versionNo"] = workflow.VersionNo,
                    ["publishedBy"] = workflow.PublishedBy,
                    ["archivedVersions"] = replaced.Select(w => w.VersionNo).OrderBy(v => v).ToList()
                }),
            cancellationToken);

        return WorkflowMapping.ToDetail(workflow);
    }
}
