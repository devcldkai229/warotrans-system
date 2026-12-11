using System.Text.Json;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.WorkflowExecution.Entities;

namespace WaroTrans.WorkflowExecution.Execution;

/// <summary>
/// N7: putting a container away at a shelf. The robot stops at the destination shelf and a person puts the container on
/// it. Two things go wrong in a warehouse:
/// <list type="bullet">
/// <item>The person puts it on the wrong shelf (the next one along). When they scan the shelf label at the drop-off, a
/// label that is not the destination is refused (putaway_location_mismatch), so the stock never says "shelf Y" while
/// the box sits on shelf X.</item>
/// <item>The destination shelf (or level) is full. The person scans the shelf they really used (same warehouse, active)
/// and says why (SHELF_FULL, LEVEL_FULL, SHELF_BLOCKED): the drop-off is confirmed there, the stock posting records that
/// shelf and level (not the planned one), the request detail is updated, and the Administrators get an issue so the
/// planned shelf gets looked at.</item>
/// </list>
/// Without a shelf scan the drop-off is confirmed as before (the planned shelf). A drop-off at a gate or dock has no
/// shelf, so no shelf can be scanned there.
/// </summary>
public sealed partial class JobExecutionEngine
{
    public static readonly IReadOnlySet<string> PutawayReasons =
        new HashSet<string>(StringComparer.Ordinal) { "SHELF_FULL", "LEVEL_FULL", "SHELF_BLOCKED" };

    /// <summary>HandoverConfirmation evidence keys of a drop-off whose shelf was scanned.</summary>
    public const string PutawayLocationKey = "putawayStorageLocationId";
    public const string PutawayLevelKey = "putawayLevelNo";
    public const string PutawayReasonKey = "putawayReason";
    public const string PlannedLocationKey = "plannedStorageLocationId";
    public const string PlannedLevelKey = "plannedLevelNo";

    internal sealed record PutawayDecision(
        Guid PlannedLocation, string PlannedCode, short PlannedLevel, Guid ActualLocation, string ActualCode, short ActualLevel, string? Reason)
    {
        public bool Elsewhere => PlannedLocation != ActualLocation || PlannedLevel != ActualLevel;
    }

    /// <returns>Null when no shelf was scanned (the planned shelf, as before).</returns>
    private async Task<PutawayDecision?> CheckPutawayAsync(Job job, Guid containerId, HumanConfirmationSource source, CancellationToken cancellationToken)
    {
        var reason = string.IsNullOrWhiteSpace(source.PutawayReason) ? null : source.PutawayReason.Trim().ToUpperInvariant();
        if (string.IsNullOrWhiteSpace(source.LocationCode) && source.LevelNo is null && reason is null)
        {
            return null;
        }

        if (ContextGuid(job, containerId, "destination.storageLocationId") is not { } planned)
        {
            throw new DomainValidationException("This drop-off is not at a shelf (a gate or a dock): there is no shelf label to scan.",
                "putaway_not_a_shelf");
        }

        if (string.IsNullOrWhiteSpace(source.LocationCode))
        {
            throw new DomainValidationException("Scan the label of the shelf you put the container on.", "putaway_location_scan_required");
        }

        if (source.LevelNo is < 1)
        {
            throw new DomainValidationException("Shelf level starts at 1.", "container_level_invalid");
        }

        if (reason is not null && !PutawayReasons.Contains(reason))
        {
            throw new DomainValidationException($"Reason must be one of {string.Join(", ", PutawayReasons)}.", "putaway_reason_invalid");
        }

        if (warehouse is null)
        {
            throw new AppException("Shelves cannot be checked now.", 503, "warehouse_unavailable");
        }

        var code = source.LocationCode.Trim();
        var map = await navigation.GetMapVersionAsync(job.MapVersionId, cancellationToken);
        var shelf = map is null ? null : await warehouse.FindStorageLocationByCodeAsync(map.WarehouseId, code, cancellationToken);
        if (shelf is null)
        {
            throw new DomainValidationException($"No shelf in use in this warehouse has the label '{code}'.", "putaway_location_unknown");
        }

        var plannedLevel = (short)(ContextInt(job, containerId, "destination.levelNo") ?? 1);
        var plannedCode = (await warehouse.GetStorageLocationsAsync([planned], cancellationToken)).FirstOrDefault()?.Code ?? "?";
        var level = source.LevelNo ?? (shelf.Id == planned ? plannedLevel : (short)1);
        var decision = new PutawayDecision(planned, plannedCode, plannedLevel, shelf.Id, shelf.Code, level, reason);
        if (decision.Elsewhere && reason is null)
        {
            logger.LogWarning("Job {JobNo}: shelf {Scanned} level {Level} scanned, container goes to {Planned} level {PlannedLevel}: refused",
                job.JobNo, shelf.Code, level, plannedCode, plannedLevel);
            throw new DomainValidationException(
                $"You scanned shelf {shelf.Code} level {level}, but this container goes to shelf {plannedCode} level {plannedLevel}. "
                + $"Put it on {plannedCode} level {plannedLevel}; if that place is full, say so (shelf full) and keep it where you scanned.",
                "putaway_location_mismatch");
        }

        return decision;
    }

    private static void AddPutawayEvidence(HandoverConfirmation confirmation, PutawayDecision putaway)
    {
        var evidence = confirmation.Evidence is null
            ? new Dictionary<string, JsonElement>()
            : new Dictionary<string, JsonElement>(confirmation.Evidence);
        evidence[PutawayLocationKey] = JsonSerializer.SerializeToElement(putaway.ActualLocation);
        evidence[PutawayLevelKey] = JsonSerializer.SerializeToElement(putaway.ActualLevel);
        evidence[PlannedLocationKey] = JsonSerializer.SerializeToElement(putaway.PlannedLocation);
        evidence[PlannedLevelKey] = JsonSerializer.SerializeToElement(putaway.PlannedLevel);
        if (putaway.Reason is not null)
        {
            evidence[PutawayReasonKey] = JsonSerializer.SerializeToElement(putaway.Reason);
        }

        confirmation.Evidence = evidence;
    }

    /// <summary>The shelf a drop-off really went to, from its confirmation evidence; null: the planned one.</summary>
    public static (Guid Location, short Level, string? Reason)? PutawayFromEvidence(IReadOnlyDictionary<string, JsonElement>? evidence)
    {
        if (evidence is null
            || !evidence.TryGetValue(PutawayLocationKey, out var location) || location.ValueKind != JsonValueKind.String
            || !evidence.TryGetValue(PutawayLevelKey, out var level) || level.ValueKind != JsonValueKind.Number)
        {
            return null;
        }

        var reason = evidence.TryGetValue(PutawayReasonKey, out var r) && r.ValueKind == JsonValueKind.String ? r.GetString() : null;
        return (location.GetGuid(), level.GetInt16(), reason);
    }

    private async Task ReportPutawayElsewhereAsync(Job job, JobContainer container, PutawayDecision putaway, Guid? userId, CancellationToken cancellationToken)
    {
        logger.LogWarning("Job {JobNo}: container {ContainerId} put on {Actual} level {Level} instead of {Planned} level {PlannedLevel} ({Reason})",
            job.JobNo, container.ContainerId, putaway.ActualCode, putaway.ActualLevel, putaway.PlannedCode, putaway.PlannedLevel, putaway.Reason);
        if (issueReporter is null)
        {
            return;
        }

        try
        {
            await issueReporter.ReportAsync(new SystemIssueDraft($"putaway-elsewhere:{job.Id}:{container.ContainerId}", job.Id, job.JobNo, userId,
                AssignedRobot(job), container.ContainerId,
                $"Shelf {putaway.PlannedCode} level {putaway.PlannedLevel} could not take the container ({putaway.Reason}); it was put on shelf "
                + $"{putaway.ActualCode} level {putaway.ActualLevel} instead (scanned at the drop-off of job {job.JobNo}). The stock shows the new "
                + $"place. Check shelf {putaway.PlannedCode}: what is on it that the system does not know about?",
                TransportRequestId: container.TransportRequestId), cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The container is already stored; the note to the Administrators must not undo that.
            logger.LogWarning(ex, "Job {JobNo}: putaway issue not opened", job.JobNo);
        }
    }
}
