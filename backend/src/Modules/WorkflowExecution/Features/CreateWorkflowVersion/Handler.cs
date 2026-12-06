using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Features.Shared;
using WaroTrans.WorkflowExecution.Persistence;

namespace WaroTrans.WorkflowExecution.Features.CreateWorkflowVersion;

public sealed class CreateWorkflowVersionHandler(
    WorkflowExecutionDbContext db,
    ICurrentUser currentUser)
{
    public async Task<WorkflowDetailDto> HandleAsync(Guid id, CancellationToken cancellationToken)
    {
        var source = await db.Workflows
            .AsNoTracking()
            .Include(w => w.Tasks)
            .ThenInclude(t => t.Steps)
            .FirstOrDefaultAsync(w => w.Id == id, cancellationToken)
            ?? throw new NotFoundException($"Workflow '{id}' was not found.", "workflow_not_found");

        // A new version comes from the PUBLISHED one, or from an ARCHIVED one to bring it back.
        if (source.Status is not (WorkflowStatus.PUBLISHED or WorkflowStatus.ARCHIVED))
        {
            throw new ConflictException(
                "Only PUBLISHED or ARCHIVED workflows can be versioned.",
                "workflow_not_published");
        }

        if (await db.Workflows.AnyAsync(w => w.Code == source.Code && w.Status == WorkflowStatus.DRAFT, cancellationToken))
        {
            throw new ConflictException(
                $"Workflow '{source.Code}' already has a DRAFT version: finish or delete it first.",
                "workflow_draft_exists");
        }

        // After the highest version of the code, not after the source: drafted from v2 while v4 exists gives v5.
        var nextVersion = await db.Workflows.Where(w => w.Code == source.Code).MaxAsync(w => w.VersionNo, cancellationToken) + 1;
        var exists = await db.Workflows.AnyAsync(
            w => w.Code == source.Code && w.VersionNo == nextVersion,
            cancellationToken);
        if (exists)
        {
            throw new ConflictException(
                $"Workflow '{source.Code}' version {nextVersion} already exists.",
                "workflow_version_exists");
        }

        var model = WorkflowMapping.ToDefinitionModel(source);
        var clone = new Workflow
        {
            Id = Guid.NewGuid(),
            VersionNo = nextVersion,
            Status = WorkflowStatus.DRAFT,
            StaffVisible = source.StaffVisible,
            CreatedBy = currentUser.AccountId ?? Guid.Empty,
            CreatedAt = DateTimeOffset.UtcNow
        };

        WorkflowMapping.ApplyDefinition(clone, model);
        db.Workflows.Add(clone);
        await db.SaveChangesAsync(cancellationToken);

        return WorkflowMapping.ToDetail(clone);
    }
}
