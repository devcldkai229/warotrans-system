using MongoDB.Driver;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.Operations.Documents;
using WaroTrans.Operations.Enums;

namespace WaroTrans.Operations.Features.IssueReports;

/// <summary>
/// The issue of a container that failed the quality inspection. Its photos (before / after) and its history live here;
/// what happens to the goods and to the request is the inspection case of Transportation, which resolves the issue.
/// </summary>
public sealed partial class IssueService : IInspectionIssues
{
    internal const string InspectionWarehouseField = "inspectionWarehouseId";

    internal static bool IsInspectionIssue(IssueReport issue) =>
        issue.Metadata.TryGetValue(InspectionWarehouseField, out var warehouse) && warehouse.IsString;

    internal static IReadOnlyList<string> DefectsOf(IssueReport issue) =>
        issue.Metadata.TryGetValue("defects", out var defects) && defects.IsBsonArray
            ? defects.AsBsonArray.Select(d => d.AsString).ToList()
            : issue.ProblemCode is null ? [] : [issue.ProblemCode];

    /// <summary>A photo from before stages existed shows the problem.</summary>
    private static string StageOf(EvidenceItem photo) => photo.Stage ?? InspectionPhotoStages.Before;

    public async Task<IReadOnlyDictionary<Guid, InspectionPhotoCount>> CountPhotosAsync(
        IReadOnlyCollection<Guid> issueIds, CancellationToken cancellationToken = default)
    {
        if (issueIds.Count == 0) return new Dictionary<Guid, InspectionPhotoCount>();
        var issues = await mongo.IssueReports.Find(Builders<IssueReport>.Filter.In(i => i.Id, issueIds))
            .Project<IssueReport>(WithoutPhotoBytes)
            .ToListAsync(cancellationToken);
        return issues.ToDictionary(i => i.Id, i =>
        {
            var photos = i.Evidence.Where(e => e.Data?.Contains(PhotoIdField) == true).ToList();
            return new InspectionPhotoCount(
                photos.Count(p => StageOf(p) == InspectionPhotoStages.Before),
                photos.Count(p => StageOf(p) == InspectionPhotoStages.After));
        });
    }

    public async Task ResolveAsync(
        Guid issueId, string outcome, string resolution, Guid? actorId, CancellationToken cancellationToken = default)
    {
        for (var attempt = 1; ; attempt++)
        {
            var issue = await mongo.IssueReports.Find(i => i.Id == issueId)
                .Project<IssueReport>(WithoutPhotoBytes).FirstOrDefaultAsync(cancellationToken);
            if (issue is null || !IssueLifecycle.IsOpen(issue.Status)) return;

            var now = clock.GetUtcNow();
            var saved = await mongo.IssueReports.FindOneAndUpdateAsync(
                Builders<IssueReport>.Filter.Where(i => i.Id == issueId && i.Version == issue.Version),
                Builders<IssueReport>.Update
                    .Set(i => i.Status, IssueStatus.RESOLVED)
                    .Set(i => i.ResolvedAt, now)
                    .Set(i => i.ResolvedBy, actorId)
                    .Set(i => i.Resolution, resolution)
                    .Set(i => i.ContainerOutcome, outcome)
                    .Set(i => i.UpdatedAt, now)
                    .Inc(i => i.Version, 1),
                new FindOneAndUpdateOptions<IssueReport> { ReturnDocument = ReturnDocument.After, Projection = WithoutPhotoBytes },
                cancellationToken);
            if (saved is null)
            {
                // Someone assigned it or added a photo at the same moment: read it again.
                if (attempt >= 5) throw new InvalidOperationException($"Issue {issue.Code} kept changing while it was being resolved.");
                continue;
            }

            await audit.RecordAsync(
                new AuditEntry("issue.status_changed", Entity, issueId,
                    Before: new Dictionary<string, object?> { ["status"] = issue.Status.ToString() },
                    After: new Dictionary<string, object?> { ["status"] = nameof(IssueStatus.RESOLVED), ["resolution"] = resolution }),
                cancellationToken);
            await notifications.ResolveAsync($"issue:{issueId}:open", cancellationToken);
            return;
        }
    }
}
