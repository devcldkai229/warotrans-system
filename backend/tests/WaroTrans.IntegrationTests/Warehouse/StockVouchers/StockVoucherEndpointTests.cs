using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WaroTrans.Identity.Enums;
using WaroTrans.IntegrationTests.Identity;
using WaroTrans.IntegrationTests.Infrastructure;
using WaroTrans.IntegrationTests.Transportation;
using WaroTrans.Navigation.Entities;
using WaroTrans.Navigation.Enums;
using WaroTrans.Navigation.Persistence;
using WaroTrans.Warehouse.Features.CreateContainer;
using WaroTrans.Warehouse.Contracts;
using WaroTrans.Warehouse.Entities;
using WaroTrans.Warehouse.Enums;
using WaroTrans.Warehouse.Persistence;
using WarehouseEntity = WaroTrans.Warehouse.Entities.Warehouse;

namespace WaroTrans.IntegrationTests.Warehouse.StockVouchers;

public sealed record VoucherLineDto(Guid Id, int LineNo, Guid ContainerId, string ContainerBarcode, string ContainerStatus, bool Done);

public sealed record VoucherDto(
    Guid Id,
    string Code,
    string Type,
    string Status,
    int ContainerCount,
    int DoneCount,
    IReadOnlyList<VoucherLineDto> Lines);

public sealed record VoucherListDto(IReadOnlyList<VoucherDto> Items, int Total);

[Collection(IntegrationCollection.Name)]
public sealed class StockVoucherEndpointTests(WaroTransWebApplicationFactory factory)
    : IntegrationTestBase(factory)
{
    private async Task<(HttpClient Client, string Token)> SignInAsync(AccountRole role = AccountRole.STAFF, string username = "sam")
    {
        await Factory.CreateAccountAsync(username, role);
        var client = CreateAnonymousClient();
        return (client, (await client.LoginAsync(username)).AccessToken);
    }

    private async Task<T> WithDbAsync<T>(Func<WarehouseDbContext, Task<T>> action)
    {
        await using var scope = Factory.Services.CreateAsyncScope();
        return await action(scope.ServiceProvider.GetRequiredService<WarehouseDbContext>());
    }

    private readonly Guid _jobId = Guid.NewGuid();

    private async Task DeliverAsync(Guid containerId, Guid? shelfId, short? level)
    {
        await using var scope = Factory.Services.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<IContainerMovementRecorder>()
            .RecordDeliveredAsync(new ContainerDelivery(containerId, shelfId, level, _jobId, Guid.NewGuid()));
    }

    private async Task StageAsync(Guid containerId, Guid warehouseId)
    {
        await using var scope = Factory.Services.CreateAsyncScope();
        var navigation = scope.ServiceProvider.GetRequiredService<NavigationDbContext>();
        var map = new MapVersion { Id = Guid.NewGuid(), WarehouseId = warehouseId, Code = "MAP-WH-A", Name = "Main", VersionNo = 1, Status = MapStatus.PUBLISHED };
        var gate = new Endpoint { Id = Guid.NewGuid(), MapVersionId = map.Id, Code = "EP-OUTBOUND-1", Name = "Outbound 1", EndpointType = EndpointType.WAYPOINT, IsEnabled = true };
        navigation.AddRange(map, gate);
        await navigation.SaveChangesAsync();
        await scope.ServiceProvider.GetRequiredService<IContainerMovementRecorder>()
            .RecordDeliveredAsync(new ContainerDelivery(containerId, null, null, _jobId, Guid.NewGuid(), gate.Id, warehouseId));
    }

    private Task<(WarehouseEntity Warehouse, Product Product, StorageLocation Shelf)> SeedAsync() => WithDbAsync(async db =>
    {
        var now = DateTimeOffset.UtcNow;
        var warehouse = new WarehouseEntity { Id = Guid.NewGuid(), Code = "WH-A", Name = "Main", Timezone = "Asia/Ho_Chi_Minh", IsActive = true, CreatedAt = now };
        var category = new ProductCategory { Id = Guid.NewGuid(), Code = "CAT-BOX", Name = "Boxes" };
        var product = new Product { Id = Guid.NewGuid(), CategoryId = category.Id, Sku = "SKU-BOX", Name = "Carton", IsActive = true, CreatedAt = now, UpdatedAt = now };
        var shelf = new StorageLocation { Id = Guid.NewGuid(), WarehouseId = warehouse.Id, EndpointId = Guid.NewGuid(), Code = "SHELF-1", Name = "Shelf 1", IsActive = true, CreatedAt = now };
        db.AddRange(warehouse, category, product, shelf);
        await db.SaveChangesAsync();
        return (warehouse, product, shelf);
    });

    private Task<Guid> SeedStoredContainerAsync(Product product, StorageLocation shelf) => WithDbAsync(async db =>
    {
        var now = DateTimeOffset.UtcNow;
        var container = new Container
        {
            Id = Guid.NewGuid(), ProductId = product.Id, Barcode = $"CTN-{Guid.NewGuid():N}"[..20], Status = ContainerStatus.STORED,
            CurrentStorageLocationId = shelf.Id, CurrentLevelNo = 1, CreatedBy = Guid.NewGuid(), CreatedAt = now, UpdatedAt = now
        };
        db.Containers.Add(container);
        var stock = await db.InventoryStocks.FirstOrDefaultAsync(s => s.ProductId == product.Id && s.StorageLocationId == shelf.Id && s.LevelNo == 1);
        if (stock is null)
        {
            db.InventoryStocks.Add(new InventoryStock { Id = Guid.NewGuid(), ProductId = product.Id, StorageLocationId = shelf.Id, LevelNo = 1, ContainerCount = 1, UpdatedAt = now });
        }
        else
        {
            stock.ContainerCount++;
        }

        await db.SaveChangesAsync();
        return container.Id;
    });

    private Task<int> StockAsync(Guid productId, Guid shelfId) => WithDbAsync(db =>
        db.InventoryStocks.Where(s => s.ProductId == productId && s.StorageLocationId == shelfId && s.LevelNo == 1)
            .Select(s => s.ContainerCount).FirstOrDefaultAsync());

    private static async Task<T> ReadAsync<T>(HttpResponseMessage response, HttpStatusCode expected = HttpStatusCode.OK)
    {
        Assert.True(expected == response.StatusCode, $"{(int)response.StatusCode}: {await response.Content.ReadAsStringAsync()}");
        return (await response.Content.ReadFromJsonAsync<T>())!;
    }

    [Fact]
    public async Task Outbound_voucher_confirmed_up_front_completes_when_the_robot_delivers_at_the_gate()
    {
        // Confirm up front, complete with the robots: the goods are put on the voucher while still on their shelf; the
        // voucher is confirmed before any robot moves; a container counts as issued once a robot delivers it at the gate.
        var (client, token) = await SignInAsync();
        var (warehouse, product, shelf) = await SeedAsync();
        var older = await SeedStoredContainerAsync(product, shelf);
        await SeedStoredContainerAsync(product, shelf);

        var voucher = await ReadAsync<VoucherDto>(
            await client.SendWithTokenAsync(HttpMethod.Post, "/api/warehouse/stock-vouchers", token,
                new { warehouseId = warehouse.Id, type = "OUTBOUND", referenceNo = "SO-9" }),
            HttpStatusCode.Created);
        Assert.StartsWith("PX-", voucher.Code);

        var picked = await ReadAsync<VoucherDto>(await client.SendWithTokenAsync(
            HttpMethod.Post, $"/api/warehouse/stock-vouchers/{voucher.Id}/lines", token, new { containerIds = new[] { older } }));
        Assert.Equal(older, Assert.Single(picked.Lines).ContainerId);

        var confirmed = await ReadAsync<VoucherDto>(await client.SendWithTokenAsync(
            HttpMethod.Post, $"/api/warehouse/stock-vouchers/{voucher.Id}/confirm", token));
        Assert.Equal("CONFIRMED", confirmed.Status);
        Assert.Equal(0, confirmed.DoneCount);
        Assert.Equal(2, await StockAsync(product.Id, shelf.Id));

        await StageAsync(older, warehouse.Id);

        // Its only line is done: the voucher completes by itself (CONFIRMED -> COMPLETED).
        var after = await ReadAsync<VoucherDto>(await client.GetWithTokenAsync($"/api/warehouse/stock-vouchers/{voucher.Id}", token));
        Assert.Equal("COMPLETED", after.Status);
        Assert.Equal(1, after.DoneCount);
        Assert.Equal("ISSUED", after.Lines[0].ContainerStatus);
        Assert.Equal(1, await StockAsync(product.Id, shelf.Id));

        var list = await ReadAsync<VoucherListDto>(await client.GetWithTokenAsync(
            $"/api/warehouse/stock-vouchers?warehouseId={warehouse.Id}&type=OUTBOUND", token));
        Assert.Equal(1, Assert.Single(list.Items).DoneCount);
    }

    [Fact]
    public async Task Inbound_container_received_on_a_voucher_counts_once_it_reaches_a_shelf()
    {
        var (client, token) = await SignInAsync();
        var (warehouse, product, shelf) = await SeedAsync();
        var voucher = await ReadAsync<VoucherDto>(
            await client.SendWithTokenAsync(HttpMethod.Post, "/api/warehouse/stock-vouchers", token,
                new { warehouseId = warehouse.Id, type = "INBOUND" }),
            HttpStatusCode.Created);

        var batch = await ReadAsync<CreateContainerBatchResponse>(
            await client.SendWithTokenAsync(HttpMethod.Post, "/api/warehouse/containers", token,
                new CreateContainerRequest(WarehouseId: warehouse.Id, StockVoucherId: voucher.Id, RequestId: Guid.NewGuid(),
                    ContainerCount: 1, Groups: [new("boxes", product.Id, 1, 12)])));
        var container = Assert.Single(batch.Items);
        await ReadAsync<VoucherDto>(await client.SendWithTokenAsync(
            HttpMethod.Post, $"/api/warehouse/stock-vouchers/{voucher.Id}/confirm", token));

        await DeliverAsync(container.Id, shelf.Id, 1);

        var after = await ReadAsync<VoucherDto>(await client.GetWithTokenAsync($"/api/warehouse/stock-vouchers/{voucher.Id}", token));
        Assert.Equal(1, after.ContainerCount);
        Assert.Equal(1, after.DoneCount);
        Assert.Equal("STORED", after.Lines[0].ContainerStatus);
        Assert.Equal(1, await StockAsync(product.Id, shelf.Id));
    }

    [Fact]
    public async Task Confirmed_voucher_cannot_be_cancelled_or_changed()
    {
        var (client, token) = await SignInAsync();
        var (warehouse, product, shelf) = await SeedAsync();
        var containerId = await SeedStoredContainerAsync(product, shelf);
        var voucher = await ReadAsync<VoucherDto>(
            await client.SendWithTokenAsync(HttpMethod.Post, "/api/warehouse/stock-vouchers", token,
                new { warehouseId = warehouse.Id, type = "OUTBOUND" }),
            HttpStatusCode.Created);
        var withLine = await ReadAsync<VoucherDto>(await client.SendWithTokenAsync(
            HttpMethod.Post, $"/api/warehouse/stock-vouchers/{voucher.Id}/lines", token, new { containerIds = new[] { containerId } }));
        await ReadAsync<VoucherDto>(await client.SendWithTokenAsync(HttpMethod.Post, $"/api/warehouse/stock-vouchers/{voucher.Id}/confirm", token));

        var cancel = await client.SendWithTokenAsync(HttpMethod.Post, $"/api/warehouse/stock-vouchers/{voucher.Id}/cancel", token);
        var remove = await client.SendWithTokenAsync(HttpMethod.Delete, $"/api/warehouse/stock-vouchers/{voucher.Id}/lines/{withLine.Lines[0].Id}", token);

        Assert.Equal(HttpStatusCode.BadRequest, cancel.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, remove.StatusCode);
    }

    [Fact]
    public async Task A_technician_may_not_open_a_voucher()
    {
        var (warehouse, _, _) = await SeedAsync();
        var (client, token) = await SignInAsync(AccountRole.TECHNICIAN, "tess");

        var response = await client.SendWithTokenAsync(HttpMethod.Post, "/api/warehouse/stock-vouchers", token,
            new { warehouseId = warehouse.Id, type = "INBOUND" });

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    [Fact]
    public async Task The_same_pickup_posted_at_once_takes_one_container_off_the_shelf()
    {
        var (_, product, shelf) = await SeedAsync();
        var containerId = await SeedStoredContainerAsync(product, shelf);
        await SeedStoredContainerAsync(product, shelf);

        async Task PickUpAsync()
        {
            await using var scope = Factory.Services.CreateAsyncScope();
            await scope.ServiceProvider.GetRequiredService<IContainerMovementRecorder>()
                .RecordPickedUpAsync(new ContainerPickup(containerId, _jobId, Guid.NewGuid()));
        }

        await Task.WhenAll(PickUpAsync(), PickUpAsync(), PickUpAsync());

        Assert.Equal(1, await StockAsync(product.Id, shelf.Id));
        Assert.Equal(1, await WithDbAsync(db => db.ContainerMovements.CountAsync(m => m.ContainerId == containerId)));
    }

    [Fact]
    public async Task Staff_recovers_a_container_in_transit_and_a_technician_may_not()
    {
        var (_, product, shelf) = await SeedAsync();
        var containerId = await SeedStoredContainerAsync(product, shelf);
        await using (var scope = Factory.Services.CreateAsyncScope())
        {
            await scope.ServiceProvider.GetRequiredService<IContainerMovementRecorder>()
                .RecordPickedUpAsync(new ContainerPickup(containerId, _jobId, Guid.NewGuid()));
        }

        Assert.Equal(0, await StockAsync(product.Id, shelf.Id));
        var url = $"/api/warehouse/containers/{containerId}/recover";
        var body = new { storageLocationId = shelf.Id, levelNo = 1, note = "found on shelf" };

        var (techClient, techToken) = await SignInAsync(AccountRole.TECHNICIAN, "tina");
        Assert.Equal(HttpStatusCode.Forbidden, (await techClient.SendWithTokenAsync(HttpMethod.Post, url, techToken, body)).StatusCode);

        var (client, token) = await SignInAsync();
        var recovered = await client.SendWithTokenAsync(HttpMethod.Post, url, token, body);
        Assert.Equal(HttpStatusCode.OK, recovered.StatusCode);
        Assert.Equal(1, await StockAsync(product.Id, shelf.Id));

        var again = await client.SendWithTokenAsync(HttpMethod.Post, url, token, body);
        Assert.Equal(HttpStatusCode.Conflict, again.StatusCode);
        Assert.Equal("container_not_recoverable", await again.ReadErrorCodeAsync());
    }

    [Fact]
    public async Task Containers_put_away_by_hand_come_off_what_the_inbound_voucher_waits_for()
    {
        const string url = "/api/warehouse/containers/put-away";
        var (client, token) = await SignInAsync(AccountRole.ADMIN, "ada");
        var (warehouse, product, shelf) = await SeedAsync();
        var voucher = await ReadAsync<VoucherDto>(
            await client.SendWithTokenAsync(HttpMethod.Post, "/api/warehouse/stock-vouchers", token,
                new { warehouseId = warehouse.Id, type = "INBOUND" }),
            HttpStatusCode.Created);
        var batch = await ReadAsync<CreateContainerBatchResponse>(
            await client.SendWithTokenAsync(HttpMethod.Post, "/api/warehouse/containers", token,
                new CreateContainerRequest(WarehouseId: warehouse.Id, StockVoucherId: voucher.Id, RequestId: Guid.NewGuid(),
                    ContainerCount: 3, Groups: [new("boxes", product.Id, 3, 12)])));
        var ids = batch.Items.Select(c => c.Id).ToArray();
        object Body(params Guid[] containerIds) => new { containerIds, storageLocationId = shelf.Id, note = "carried by hand" };

        // Not before the voucher is confirmed.
        var early = await client.SendWithTokenAsync(HttpMethod.Post, url, token, Body(ids[0]));
        Assert.Equal(HttpStatusCode.Conflict, early.StatusCode);
        Assert.Equal("put_away_voucher_required", await early.ReadErrorCodeAsync());
        await ReadAsync<VoucherDto>(await client.SendWithTokenAsync(
            HttpMethod.Post, $"/api/warehouse/stock-vouchers/{voucher.Id}/confirm", token));

        // Only an Administrator.
        var (staff, staffToken) = await SignInAsync();
        Assert.Equal(HttpStatusCode.Forbidden, (await staff.SendWithTokenAsync(HttpMethod.Post, url, staffToken, Body(ids[0]))).StatusCode);

        // Two of three: both on the shelf, one left on the voucher.
        var placed = await ReadAsync<JsonElement>(await client.SendWithTokenAsync(HttpMethod.Post, url, token, Body(ids[0], ids[1])));
        Assert.Equal(2, placed.GetProperty("stored").GetInt32());
        Assert.Equal(1, placed.GetProperty("vouchers")[0].GetProperty("remaining").GetInt32());
        Assert.Equal(2, await StockAsync(product.Id, shelf.Id));
        var after = await ReadAsync<VoucherDto>(await client.GetWithTokenAsync($"/api/warehouse/stock-vouchers/{voucher.Id}", token));
        Assert.Equal(("CONFIRMED", 2, 3), (after.Status, after.DoneCount, after.ContainerCount));

        // All or none: one already on the shelf refuses the other, and nothing is counted twice.
        var mixed = await client.SendWithTokenAsync(HttpMethod.Post, url, token, Body(ids[1], ids[2]));
        Assert.Equal("container_not_awaiting_put_away", await mixed.ReadErrorCodeAsync());
        Assert.Equal(2, await StockAsync(product.Id, shelf.Id));

        // The last one completes the voucher.
        await ReadAsync<JsonElement>(await client.SendWithTokenAsync(HttpMethod.Post, url, token, Body(ids[2])));
        after = await ReadAsync<VoucherDto>(await client.GetWithTokenAsync($"/api/warehouse/stock-vouchers/{voucher.Id}", token));
        Assert.Equal(("COMPLETED", 3), (after.Status, after.DoneCount));
        Assert.Equal(3, await StockAsync(product.Id, shelf.Id));
        Assert.Equal(3, await WithDbAsync(db => db.ContainerMovements.CountAsync(m =>
            m.Type == ContainerMovementType.PUT_AWAY && m.ActorAccountId != null && m.ToStorageLocationId == shelf.Id)));
    }

    [Fact]
    public async Task A_container_a_robot_is_sent_for_cannot_be_put_away_by_hand()
    {
        var seed = await TransportRequestScenario.SeedAsync(Factory.Services, Client, "CTN-" + Guid.NewGuid().ToString("N")[..8]);
        var workflowId = await TransportRequestScenario.CreatePublishedWorkflowAsync(Client);
        await TransportRequestScenario.SubmitAsync(Client, seed, workflowId);
        // The same Container, as received on a confirmed inbound voucher and not put away yet.
        await WithDbAsync(async db =>
        {
            var now = DateTimeOffset.UtcNow;
            var box = await db.Containers.FirstAsync(c => c.Id == seed.ContainerId);
            (box.Status, box.CurrentStorageLocationId, box.CurrentLevelNo) = (ContainerStatus.CREATED, null, null);
            (box.InventoryStorageLocationId, box.InventoryLevelNo, box.WarehouseId) = (null, null, seed.WarehouseId);
            var voucher = StockVoucher.Create("PN-TEST-1", StockVoucherType.INBOUND, seed.WarehouseId, null, null, Guid.NewGuid(), now);
            voucher.AddLine(box, now);
            voucher.Confirm(Guid.NewGuid(), now);
            db.StockVouchers.Add(voucher);
            await db.SaveChangesAsync();
            box.InboundStockVoucherId = voucher.Id;
            return await db.SaveChangesAsync();
        });

        var refused = await Client.PostAsJsonAsync("/api/warehouse/containers/put-away",
            new { containerIds = new[] { seed.ContainerId }, storageLocationId = seed.DestinationLocationId });

        Assert.Equal("voucher_container_in_transport", await refused.ReadErrorCodeAsync());
        Assert.Equal(ContainerStatus.CREATED, await WithDbAsync(db => db.Containers.Where(c => c.Id == seed.ContainerId).Select(c => c.Status).FirstAsync()));
    }

    [Fact]
    public async Task Vouchers_are_closed_to_anonymous_callers()
    {
        var (warehouse, _, _) = await SeedAsync();

        var response = await CreateAnonymousClient().GetAsync($"/api/warehouse/stock-vouchers?warehouseId={warehouse.Id}");

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }
}
