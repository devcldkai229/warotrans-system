using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Authorization;

namespace WaroTrans.Warehouse.Features.PutAwayContainers;

public static class PutAwayContainersEndpoint
{
    public static RouteGroupBuilder MapPutAwayContainers(this RouteGroupBuilder group)
    {
        group.MapPost("/containers/put-away", async (
            PutAwayContainersRequest request,
            PutAwayContainersHandler handler,
            CancellationToken cancellationToken) =>
            Results.Ok(await handler.HandleAsync(request, cancellationToken)))
        .RequireRoles(AppRoles.Admin)
        .Audited("container.put_away_by_hand", "CONTAINER", null)
        .WithName("PutAwayContainers")
        .WithSummary("Put received Containers on a shelf by hand, without a robot (Admin)")
        .WithDescription(
            "Every Container must be CREATED, on an open line of a CONFIRMED phiếu nhập, and on no active Transport " +
            "Request. Each becomes STORED on the shelf, adds one to its stock and counts as done on its voucher, which " +
            "completes when no line is left. All of them or none.");

        return group;
    }
}
