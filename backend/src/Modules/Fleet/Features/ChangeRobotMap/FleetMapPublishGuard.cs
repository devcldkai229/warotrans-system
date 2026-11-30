using Microsoft.EntityFrameworkCore;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Navigation.Contracts;

namespace WaroTrans.Fleet.Features.ChangeRobotMap;

/// <summary>
/// The robot side of publishing a map: robots still assigned to the old map (they take no Job on the new one until
/// moved: Fleet → Move all to MAP-…). Warnings only: robots are moved after publishing, and localized again on the new
/// map. A robot's home endpoint is no longer required on the new map: under semantic traffic a robot's pose is confirmed
/// where it stands (its own scan or a person), the home only being one way to confirm it.
/// </summary>
public sealed class FleetMapPublishGuard(FleetDbContext db) : IMapPublishGuard
{
    public async Task<IReadOnlyList<MapPublishIssue>> CheckAsync(MapPublishContext context, CancellationToken cancellationToken = default)
    {
        var issues = new List<MapPublishIssue>();
        var robots = await db.Robots.AsNoTracking()
            .Where(r => r.WarehouseId == context.WarehouseId)
            .Select(r => new { r.Code, r.CurrentMapVersionId, r.IsEnabled })
            .ToListAsync(cancellationToken);
        var onOld = robots.Where(r => r.IsEnabled && context.ReplacedMapVersionIds.Contains(r.CurrentMapVersionId)).Select(r => r.Code).ToList();
        if (onOld.Count > 0)
        {
            issues.Add(new MapPublishIssue(MapPublishSeverity.Warn, "robots_on_old_map",
                $"{onOld.Count} robot(s) ({string.Join(", ", onOld)}) stay on the current map: move them to {context.NewMapCode} after publishing (Fleet), then localize them.",
                string.Join(", ", onOld),
                Args: new Dictionary<string, string> { ["count"] = onOld.Count.ToString(), ["robots"] = string.Join(", ", onOld), ["map"] = context.NewMapCode }));
        }

        return issues;
    }
}
