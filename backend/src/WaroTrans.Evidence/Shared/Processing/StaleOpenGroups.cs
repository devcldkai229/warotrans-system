using Microsoft.EntityFrameworkCore;
using WaroTrans.Evidence.Enums;
using WaroTrans.Evidence.Persistence;

namespace WaroTrans.Evidence.Processing;

/// <summary>
/// The last chunk of a robot that stopped sending video (offline, crashed, camera gone) would otherwise stay OPEN until
/// the robot finalizes, which a broken robot may never do. After <see cref="SegmentGrouping.StaleOpen"/> without a new
/// segment, what did arrive is sealed and queued, so the moment of the breakdown can be watched at once. If the robot
/// comes back, its next segment starts a new chunk (no hole when it follows on, see <see cref="SegmentGrouping"/>).
/// </summary>
public static class StaleOpenGroups
{
    /// <summary>Only chunks that were still being filled this recently: an old group left open (a recording from a
    /// previous deployment whose files are gone) is not dug up and failed.</summary>
    public static readonly TimeSpan Window = TimeSpan.FromHours(12);

    /// <returns>The number of groups sealed.</returns>
    public static async Task<int> SealAsync(EvidenceDbContext db, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var before = now - SegmentGrouping.StaleOpen;
        var since = now - Window;
        var stale = await db.ContinuityGroups
            .Where(g => g.Status == ContinuityGroupStatus.OPEN
                        && db.Segments.Any(s => s.ContinuityGroupId == g.Id && s.CreatedAtUtc >= since)
                        && !db.Segments.Any(s => s.ContinuityGroupId == g.Id && s.CreatedAtUtc >= before))
            .OrderBy(g => g.CapturedFromUtc)
            .Take(200)
            .ToListAsync(cancellationToken);
        foreach (var group in stale)
        {
            group.Status = ContinuityGroupStatus.SEALED;
            group.ExpectedSegmentCount = (group.LastSequenceNumber ?? group.FirstSequenceNumber) - group.FirstSequenceNumber + 1;
        }

        await db.SaveChangesAsync(cancellationToken);
        foreach (var group in stale)
        {
            await GroupReadiness.EvaluateAsync(db, group.Id, now, cancellationToken);
        }

        await db.SaveChangesAsync(cancellationToken);
        return stale.Count;
    }
}
