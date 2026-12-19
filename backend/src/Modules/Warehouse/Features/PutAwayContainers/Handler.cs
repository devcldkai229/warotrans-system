using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Features.Shared;
using WaroTrans.Warehouse.Persistence;
using WaroTrans.Warehouse.Services;

namespace WaroTrans.Warehouse.Features.PutAwayContainers;

public sealed record PutAwayContainersRequest(IReadOnlyList<Guid>? ContainerIds, Guid StorageLocationId, string? Note = null);

/// <param name="Remaining">Containers of the voucher still waiting to be put away.</param>
public sealed record PutAwayVoucherResponse(Guid Id, string Code, string Status, int Done, int Total, int Remaining);

public sealed record PutAwayContainersResponse(int Stored, string StorageLocationCode, IReadOnlyList<PutAwayVoucherResponse> Vouchers);

public sealed class PutAwayContainersHandler(
    WarehouseDbContext db,
    ContainerMovementRecorder recorder,
    IContainerTransportLookup transports,
    IMapEndpointCatalog map,
    ICurrentUser currentUser)
{
    public const int MaxContainers = 200;

    public async Task<PutAwayContainersResponse> HandleAsync(PutAwayContainersRequest request, CancellationToken cancellationToken)
    {
        var accountId = currentUser.AccountId
            ?? throw new AppException("An authenticated account is required.", 401, "unauthenticated");
        var ids = (request.ContainerIds ?? []).Distinct().ToArray();
        if (ids.Length is 0 or > MaxContainers)
            throw new DomainValidationException($"Choose between 1 and {MaxContainers} Containers.", "put_away_count_invalid");
        if (request.Note?.Trim().Length > 500)
            throw new DomainValidationException("The note is at most 500 characters.", "put_away_note_too_long");

        var shelf = await db.StorageLocations.AsNoTracking()
                .FirstOrDefaultAsync(l => l.Id == request.StorageLocationId && l.IsActive, cancellationToken)
            ?? throw new NotFoundException("The shelf was not found or is inactive.", "storage_location_not_found");
        // A receiving or shipping gate may carry a storage location too, but goods there are not put away.
        if ((await map.GetEndpointsAsync([shelf.EndpointId], cancellationToken))
            .Any(e => WarehouseGate.IsInbound(e.Code, e.EndpointType) || WarehouseGate.IsOutbound(e.Code, e.EndpointType)))
            throw new DomainValidationException($"'{shelf.Code}' is a gate, not a shelf.", "put_away_location_not_shelf");

        var voucherIds = await recorder.PutAwayByHandAsync(ids, shelf.Id, request.Note, accountId, transports, cancellationToken);

        var vouchers = new List<PutAwayVoucherResponse>();
        foreach (var id in voucherIds)
        {
            var voucher = await StockVoucherQueries.LoadDetailAsync(db, id, cancellationToken);
            vouchers.Add(new PutAwayVoucherResponse(voucher.Id, voucher.Code, voucher.Status, voucher.DoneCount, voucher.ContainerCount,
                voucher.Lines.Count(l => !l.Done && !l.ClosedShort)));
        }

        return new PutAwayContainersResponse(ids.Length, shelf.Code, vouchers.OrderBy(v => v.Code, StringComparer.Ordinal).ToList());
    }
}
