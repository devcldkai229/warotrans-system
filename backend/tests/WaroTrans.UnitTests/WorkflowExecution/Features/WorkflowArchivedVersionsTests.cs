using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.UnitTests.Warehouse.Infrastructure;
using WaroTrans.UnitTests.WorkflowExecution.Fixtures;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Features.CreateWorkflowVersion;
using WaroTrans.WorkflowExecution.Features.PublishWorkflow;
using WaroTrans.WorkflowExecution.Persistence;
using static WaroTrans.UnitTests.WorkflowExecution.Fixtures.JobRuntimeTestDb;

namespace WaroTrans.UnitTests.WorkflowExecution.Features;

/// <summary>Only one version of a workflow code is PUBLISHED: publishing a new one archives the one it replaces.</summary>
public sealed class WorkflowArchivedVersionsTests
{
    private static readonly ICurrentUser Admin = new FakeCurrentUser(role: "ADMIN");

    private static async Task<Guid> PublishNewVersionAsync(WorkflowExecutionDbContext db, Guid fromId)
    {
        var draft = await new CreateWorkflowVersionHandler(db, Admin).HandleAsync(fromId, default);
        db.ChangeTracker.Clear();
        var published = await new PublishWorkflowHandler(db, Admin, new NoAudit()).HandleAsync(draft.Id, default);
        db.ChangeTracker.Clear();
        return published.Id;
    }

    private static Task<List<(int Version, WorkflowStatus Status)>> VersionsAsync(WorkflowExecutionDbContext db, string code) =>
        db.Workflows.AsNoTracking().Where(w => w.Code == code).OrderBy(w => w.VersionNo)
            .Select(w => new ValueTuple<int, WorkflowStatus>(w.VersionNo, w.Status)).ToListAsync();

    [Fact]
    public async Task Publishing_a_new_version_archives_the_one_it_replaces()
    {
        await using var db = CreateDb();
        var v1 = await SeedPublishedAsync(db, InternalRelocationWorkflowFactory.CreatePublishable());
        db.ChangeTracker.Clear();

        await PublishNewVersionAsync(db, v1.Id);

        Assert.Equal([(1, WorkflowStatus.ARCHIVED), (2, WorkflowStatus.PUBLISHED)], await VersionsAsync(db, v1.Code));
        Assert.NotNull((await db.Workflows.AsNoTracking().SingleAsync(w => w.Id == v1.Id)).ArchivedAt);
    }

    [Fact]
    public async Task An_archived_version_is_brought_back_as_the_next_version_after_the_highest()
    {
        await using var db = CreateDb();
        var v1 = await SeedPublishedAsync(db, InternalRelocationWorkflowFactory.CreatePublishable());
        db.ChangeTracker.Clear();
        await PublishNewVersionAsync(db, v1.Id);

        await PublishNewVersionAsync(db, v1.Id); // drafted from the archived v1

        Assert.Equal([(1, WorkflowStatus.ARCHIVED), (2, WorkflowStatus.ARCHIVED), (3, WorkflowStatus.PUBLISHED)],
            await VersionsAsync(db, v1.Code));
    }

    [Fact]
    public async Task A_second_draft_of_the_same_code_is_refused()
    {
        await using var db = CreateDb();
        var v1 = await SeedPublishedAsync(db, InternalRelocationWorkflowFactory.CreatePublishable());
        db.ChangeTracker.Clear();
        await new CreateWorkflowVersionHandler(db, Admin).HandleAsync(v1.Id, default);
        db.ChangeTracker.Clear();

        var refused = await Assert.ThrowsAsync<ConflictException>(() =>
            new CreateWorkflowVersionHandler(db, Admin).HandleAsync(v1.Id, default));
        Assert.Equal("workflow_draft_exists", refused.Code);
    }

    private sealed class NoAudit : IAuditTrail
    {
        public Task RecordAsync(AuditEntry entry, CancellationToken cancellationToken = default) => Task.CompletedTask;
    }
}
