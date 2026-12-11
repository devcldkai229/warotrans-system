using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Features.ListStorageLocations;
using WaroTrans.Warehouse.Persistence;

namespace WaroTrans.Warehouse.Features.SetStorageLocationStatus;

public sealed class SetStorageLocationStatusHandler(
    WarehouseDbContext dbContext,
    IMapEndpointCatalog endpointCatalog,
    ICurrentUser currentUser,
    ILogger<SetStorageLocationStatusHandler> logger,
    IContainerTransportLookup? transports = null)
{
    public async Task<StorageLocationListItemResponse> HandleAsync(
        Guid id,
        SetStorageLocationStatusRequest request,
        CancellationToken cancellationToken = default)
    {
        var location = await dbContext.StorageLocations.SingleOrDefaultAsync(l => l.Id == id, cancellationToken)
            ?? throw new NotFoundException($"Storage location '{id}' was not found.", "storage_location_not_found");

        // Setting the status it already has is accepted and changes nothing.
        if (location.IsActive != request.IsActive)
        {
            if (!request.IsActive)
            {
                var held = await dbContext.Containers.CountAsync(c => c.CurrentStorageLocationId == id, cancellationToken);
                if (held > 0)
                {
                    throw new ConflictException(
                        $"Storage location '{location.Code}' still holds {held} container(s). Move them first.",
                        "storage_location_in_use");
                }

                // N9: a shelf taken out of use (maintenance) while a robot is on its way to or from it: the robot would
                // arrive at a place nobody may use, with cargo it can no longer put down. Those lines finish (or are
                // cancelled) first; new requests already refuse an inactive shelf.
                var inTransport = transports is null ? 0
                    : await transports.CountActiveTransportsAtLocationAsync(id, location.EndpointId, cancellationToken);
                if (inTransport > 0)
                {
                    throw new ConflictException(
                        $"Storage location '{location.Code}' has {inTransport} open transport line(s) going to or from it. "
                        + "Let them finish or cancel them, then take the location out of use.",
                        "storage_location_in_transport");
                }
            }

            location.IsActive = request.IsActive;
            await dbContext.SaveChangesAsync(cancellationToken);

            logger.LogInformation(
                "Storage location {LocationId} set to {Status} by {AccountId}",
                location.Id,
                request.IsActive ? "active" : "inactive",
                currentUser.AccountId);
        }

        var warehouseName = await dbContext.Warehouses
            .AsNoTracking()
            .Where(w => w.Id == location.WarehouseId)
            .Select(w => w.Name)
            .FirstOrDefaultAsync(cancellationToken) ?? string.Empty;
        var endpoint = (await endpointCatalog.GetEndpointsAsync([location.EndpointId], cancellationToken)).FirstOrDefault();

        return StorageLocationListItemResponse.From(location, warehouseName, endpoint);
    }
}
