using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Entities;
using WaroTrans.Warehouse.Enums;
using WaroTrans.Warehouse.Features.Shared;

namespace WaroTrans.Warehouse.Services;

public sealed partial class ContainerMovementRecorder
{
    public static string PutAwayKey(Guid voucherId, Guid containerId) => $"{voucherId:N}:{containerId:N}:PUT_AWAY";

    /// <summary>
    /// An Administrator put received Containers on a shelf by hand, without a robot. Same books as a robot delivery: each
    /// must be waiting on a CONFIRMED phiếu nhập, its stock goes on the shelf, its line counts as done, and the voucher
    /// completes when nothing is left. All of them or none.
    /// </summary>
    /// <returns>The vouchers these Containers came in on.</returns>
    public async Task<IReadOnlyList<Guid>> PutAwayByHandAsync(
        IReadOnlyCollection<Guid> containerIds,
        Guid storageLocationId,
        string? note,
        Guid actorAccountId,
        IContainerTransportLookup transports,
        CancellationToken cancellationToken = default)
    {
        IReadOnlyList<Guid> vouchers = [];
        try
        {
            await WithRetryAsync(
                async () => vouchers = await PutAwayCoreAsync(containerIds, storageLocationId, note, actorAccountId, transports, cancellationToken),
                cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            throw new ConflictException("A Container was changed at the same time; reload and try again.", "container_conflict");
        }

        return vouchers;
    }

    private async Task<IReadOnlyList<Guid>> PutAwayCoreAsync(
        IReadOnlyCollection<Guid> containerIds,
        Guid storageLocationId,
        string? note,
        Guid actorAccountId,
        IContainerTransportLookup transports,
        CancellationToken ct)
    {
        const short level = 1; // shelves have no levels in use
        var boxes = await WarehouseWriteLocks.ContainersAsync(dbContext, containerIds, ct);
        if (boxes.Count != containerIds.Count)
            throw new NotFoundException("A selected Container was not found.", "container_not_found");

        // The open line of a CONFIRMED phiếu nhập is what allows it: goods never appear on a shelf without one.
        var ids = boxes.Select(b => b.Id).ToArray();
        var voucherOf = await dbContext.StockVoucherLines.AsNoTracking()
            .Where(l => ids.Contains(l.ContainerId) && l.ClosedShortAt == null
                && l.StockVoucher.Type == StockVoucherType.INBOUND && l.StockVoucher.Status == StockVoucherStatus.CONFIRMED)
            .ToDictionaryAsync(l => l.ContainerId, l => l.StockVoucherId, ct);
        foreach (var box in boxes)
        {
            if (box.Status is not (ContainerStatus.CREATED or ContainerStatus.PACKED))
                throw new ConflictException(
                    $"Container '{box.Barcode}' is {box.Status}; only a received Container not put away yet can be placed by hand.",
                    "container_not_awaiting_put_away");
            if (!voucherOf.TryGetValue(box.Id, out var voucherId) || box.InboundStockVoucherId != voucherId)
                throw new ConflictException(
                    $"Container '{box.Barcode}' is not on a confirmed inbound voucher. Create and confirm one first.",
                    "put_away_voucher_required");
            if (box.HeldForProblem)
                throw new ConflictException(
                    $"Container '{box.Barcode}' is held for {box.HoldReasonCode}: resolve its issue first.", "container_held_for_issue");
        }

        // After the row locks: a robot already sent for one of them keeps it.
        await StockVoucherStore.EnsureNotInTransportAsync(transports, boxes, ct);

        await WarehouseWriteLocks.StockAsync(dbContext, boxes.Select(b => b.ProductId), ct);
        var now = DateTimeOffset.UtcNow;
        foreach (var box in boxes)
        {
            var movement = new ContainerMovement
            {
                Id = Guid.NewGuid(),
                ContainerId = box.Id,
                Type = ContainerMovementType.PUT_AWAY,
                FromStatus = box.Status,
                ToStatus = ContainerStatus.STORED,
                FromStorageLocationId = box.CurrentStorageLocationId,
                FromLevelNo = box.CurrentLevelNo,
                FromEndpointId = box.CurrentEndpointId,
                ToStorageLocationId = storageLocationId,
                ToLevelNo = level,
                IdempotencyKey = PutAwayKey(voucherOf[box.Id], box.Id),
                ActorAccountId = actorAccountId,
                Note = string.IsNullOrWhiteSpace(note) ? null : note.Trim(),
                OccurredAt = now
            };
            await InventoryAccounting.TransferAsync(dbContext, box, storageLocationId, level, now, ct);
            box.Status = ContainerStatus.STORED;
            box.CurrentStorageLocationId = storageLocationId;
            box.CurrentLevelNo = level;
            box.CurrentEndpointId = null;
            box.UpdatedAt = now;
            dbContext.ContainerMovements.Add(movement);
        }

        foreach (var first in boxes.DistinctBy(b => voucherOf[b.Id]))
            await CompleteFinishedVouchersAsync(first, now, ct);
        await dbContext.SaveChangesAsync(ct);

        logger.LogInformation("{Count} Containers put on shelf {StorageLocationId} by hand by {AccountId}", boxes.Count, storageLocationId, actorAccountId);
        return voucherOf.Values.Distinct().ToList();
    }
}
