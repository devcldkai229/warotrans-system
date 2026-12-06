using WaroTrans.Navigation.Services;
using Microsoft.EntityFrameworkCore;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.Persistence.CodeSequences;
using WaroTrans.Navigation.Entities;
using WaroTrans.Navigation.Enums;
using WaroTrans.Navigation.Features.CreateEndpoint;
using WaroTrans.Navigation.Features.GetEndpoint;
using WaroTrans.Navigation.Features.UpdateEndpoint;
using WaroTrans.Navigation.Persistence;

namespace WaroTrans.UnitTests.Navigation;

public class EndpointTests
{
    /// <summary>
    /// The real generator needs PostgreSQL (SELECT ... FOR UPDATE); it is covered by integration tests.
    /// This fake records the suffix the handler passes in and returns a fixed code.
    /// </summary>
    private sealed class FakeCodeGenerator(string codeToReturn = "EP-GENERATED") : IBusinessCodeGenerator
    {
        public List<string> EndpointSuffixes { get; } = [];

        public Task<string> NextEndpointCodeAsync(string suffix, CancellationToken cancellationToken = default)
        {
            EndpointSuffixes.Add(suffix);
            return Task.FromResult(codeToReturn);
        }

        public Task<string> NextWarehouseCodeAsync(CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextCategoryCodeAsync(string suffix, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextSkuCodeAsync(string prefix, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextMapVersionCodeAsync(string warehouseCode, int versionNo, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextEdgeCodeAsync(string suffix, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextZoneCodeAsync(string suffix, CancellationToken cancellationToken = default) =>
            Task.FromResult($"ZONE-{suffix}");
        public Task<string> NextRobotCodeAsync(CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextContainerCodeAsync(DateOnly? day = null, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextRequestCodeAsync(DateOnly? day = null, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextJobCodeAsync(DateOnly? day = null, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextInboundVoucherCodeAsync(DateOnly? day = null, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<string> NextOutboundVoucherCodeAsync(DateOnly? day = null, CancellationToken cancellationToken = default) => throw new NotSupportedException();
    }

    private static NavigationDbContext CreateDbContext()
    {
        var options = new DbContextOptionsBuilder<NavigationDbContext>()
            .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString())
            .Options;

        return new NavigationDbContext(options);
    }

    private static MapVersion AddMap(NavigationDbContext dbContext, MapStatus status = MapStatus.DRAFT)
    {
        var map = new MapVersion
        {
            Id = Guid.NewGuid(),
            WarehouseId = Guid.NewGuid(),
            VersionNo = 1,
            Name = "Map",
            Status = status,
            Code = $"MAP-{Guid.NewGuid():N}"[..20],
            MapUri = "/map-assets/map.pgm",
            FrameId = "map",
            Resolution = 0.05,
            CreatedAt = DateTimeOffset.UtcNow
        };
        dbContext.MapVersions.Add(map);
        return map;
    }

    private static Endpoint AddEndpoint(NavigationDbContext dbContext, Guid mapVersionId, EndpointType type, string code)
    {
        var endpoint = new Endpoint
        {
            Id = Guid.NewGuid(),
            MapVersionId = mapVersionId,
            Code = code,
            Name = code,
            EndpointType = type,
            X = 1,
            Y = 1,
            Yaw = 0,
            PositionTolerance = 0.1,
            YawTolerance = 0.2,
            IsEnabled = true
        };
        dbContext.Endpoints.Add(endpoint);
        return endpoint;
    }

    private static CreateEndpointHandler CreateHandler(NavigationDbContext dbContext, IBusinessCodeGenerator? codeGenerator = null,
        IMapAssetStore? assets = null) =>
        new(dbContext, new EndpointStorage(dbContext, new NoStorageLocations()), codeGenerator ?? new FakeCodeGenerator(),
            new CreateEndpointValidator(), new MapCostmapService(assets ?? new FakeMapAssets(null)));

    private static UpdateEndpointHandler UpdateHandler(NavigationDbContext dbContext, IMapAssetStore? assets = null) =>
        new(dbContext, new EndpointStorage(dbContext, new NoStorageLocations()), new UpdateEndpointValidator(),
            new MapCostmapService(assets ?? new FakeMapAssets(null)));

    /// <summary>An occupancy image for the costmap guard; null = the map has none (the guard is skipped).</summary>
    private sealed class FakeMapAssets(byte[]? pgm) : IMapAssetStore
    {
        public string ProviderName => "Fake";

        public Task<MapAssetUris> SaveImportedAsync(Guid warehouseId, Guid mapVersionId, byte[] pgmBytes, string yamlText,
            byte[] previewPngBytes, CancellationToken cancellationToken = default) => throw new NotSupportedException();

        public Task<byte[]?> TryReadMapPgmAsync(string mapUri, Guid warehouseId, Guid mapVersionId,
            CancellationToken cancellationToken = default) => Task.FromResult(pgm);
    }

    /// <summary>20 x 20 cells of 0.05 m (1 m square), origin (0, 0), wall along the left column (x 0..0.05).</summary>
    private static byte[] RoomWithLeftWall()
    {
        var header = System.Text.Encoding.ASCII.GetBytes("P5\n20 20\n255\n");
        var px = Enumerable.Repeat((byte)254, 400).ToArray();
        for (var row = 0; row < 20; row++)
        {
            px[row * 20] = 0;
        }

        return header.Concat(px).ToArray();
    }

    [Fact]
    public async Task An_endpoint_next_to_a_wall_is_refused_and_one_in_the_free_area_is_placed()
    {
        await using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();
        var assets = new FakeMapAssets(RoomWithLeftWall());

        // 0.10 m from the wall centre line: inside the inscribed radius (0.152 m) -> cyan, refused
        var nearWall = new CreateEndpointRequest("At the wall", "WAYPOINT", 0.125, 0.5, 0, 0.1, 0.2, true);
        var ex = await Assert.ThrowsAsync<DomainValidationException>(() => CreateHandler(dbContext, assets: assets)
            .HandleAsync(map.Id, nearWall));
        Assert.Equal("endpoint_in_costmap_blocked", ex.Code);

        // 0.5 m from the wall: free -> placed
        var free = new CreateEndpointRequest("In the room", "WAYPOINT", 0.525, 0.5, 0, 0.1, 0.2, true);
        var created = await CreateHandler(dbContext, assets: assets).HandleAsync(map.Id, free);
        Assert.Equal(0.525, created.X);
    }

    private static CreateEndpointRequest ValidCreateRequest(string type = "WAYPOINT", bool? isEnabled = null) =>
        new("Receiving dock 1", type, 12.5, 3.25, 1.57, 0.1, 0.2, isEnabled);

    private static UpdateEndpointRequest ValidUpdateRequest(string type = "WAYPOINT") =>
        new("Renamed", type, 20, 30, -1.0, 0.15, 0.3, false);

    /* ------------------------------------------------------------ CreateEndpoint */

    [Fact]
    public async Task CreateEndpoint_PersistsEndpoint_WithCodeFromGenerator()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();
        var generator = new FakeCodeGenerator("EP-RECEIVING-DOCK-1");

        var response = await CreateHandler(dbContext, generator).HandleAsync(map.Id, ValidCreateRequest());

        Assert.Equal("EP-RECEIVING-DOCK-1", response.Code);
        Assert.Equal(map.Id, response.MapVersionId);
        Assert.Equal("Receiving dock 1", response.Name);
        Assert.Equal("WAYPOINT", response.EndpointType);
        Assert.Equal(12.5, response.X);
        Assert.Equal(3.25, response.Y);
        Assert.Equal(0, response.Yaw); // endpoints have no heading (2026-11-29): a sent yaw is ignored
        Assert.Equal(0.1, response.PositionTolerance);
        Assert.Equal(Math.PI, response.YawTolerance);
        Assert.True(response.IsEnabled);

        var saved = await dbContext.Endpoints.SingleAsync();
        Assert.Equal(response.Id, saved.Id);
        Assert.Equal("EP-RECEIVING-DOCK-1", saved.Code);
        Assert.Equal(EndpointType.WAYPOINT, saved.EndpointType);
    }

    [Fact]
    public async Task CreateEndpoint_PassesTrimmedName_AsGeneratorSuffix()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();
        var generator = new FakeCodeGenerator();

        var request = ValidCreateRequest() with { Name = "  Shelf A  " };
        var response = await CreateHandler(dbContext, generator).HandleAsync(map.Id, request);

        Assert.Equal(["Shelf A"], generator.EndpointSuffixes);
        Assert.Equal("Shelf A", response.Name);
    }

    [Fact]
    public async Task CreateEndpoint_AcceptsCaseInsensitiveType()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();

        var response = await CreateHandler(dbContext).HandleAsync(map.Id, ValidCreateRequest("charger"));

        Assert.Equal("CHARGER", response.EndpointType);
    }

    [Fact]
    public async Task CreateEndpoint_RespectsExplicitIsEnabledFalse()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();

        var response = await CreateHandler(dbContext).HandleAsync(map.Id, ValidCreateRequest(isEnabled: false));

        Assert.False(response.IsEnabled);
    }

    [Fact]
    public async Task CreateEndpoint_ThrowsConflict_WhenCodeAlreadyExistsOnMap()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        AddEndpoint(dbContext, map.Id, EndpointType.WAYPOINT, "EP-SHELF-A");
        await dbContext.SaveChangesAsync();

        var ex = await Assert.ThrowsAsync<ConflictException>(() =>
            CreateHandler(dbContext, new FakeCodeGenerator("EP-SHELF-A")).HandleAsync(map.Id, ValidCreateRequest()));

        Assert.Equal("endpoint_code_conflict", ex.Code);
        Assert.Equal(1, await dbContext.Endpoints.CountAsync());
    }

    [Fact]
    public async Task CreateEndpoint_AllowsSameCode_OnDifferentMapVersion()
    {
        using var dbContext = CreateDbContext();
        var map1 = AddMap(dbContext);
        var map2 = AddMap(dbContext);
        AddEndpoint(dbContext, map1.Id, EndpointType.WAYPOINT, "EP-SHELF-A");
        await dbContext.SaveChangesAsync();

        var response = await CreateHandler(dbContext, new FakeCodeGenerator("EP-SHELF-A"))
            .HandleAsync(map2.Id, ValidCreateRequest("WAYPOINT"));

        Assert.Equal("EP-SHELF-A", response.Code);
        Assert.Equal(map2.Id, response.MapVersionId);
    }

    [Fact]
    public async Task CreateEndpoint_ThrowsNotFound_WhenMapVersionMissing()
    {
        using var dbContext = CreateDbContext();
        var generator = new FakeCodeGenerator();

        var ex = await Assert.ThrowsAsync<NotFoundException>(() =>
            CreateHandler(dbContext, generator).HandleAsync(Guid.NewGuid(), ValidCreateRequest()));

        Assert.Equal("map_version_not_found", ex.Code);
        Assert.Empty(generator.EndpointSuffixes);
    }

    [Theory]
    [InlineData(MapStatus.PUBLISHED)]
    [InlineData(MapStatus.ARCHIVED)]
    public async Task CreateEndpoint_ThrowsDomainValidation_WhenMapNotDraft(MapStatus status)
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext, status);
        await dbContext.SaveChangesAsync();
        var generator = new FakeCodeGenerator();

        var ex = await Assert.ThrowsAsync<DomainValidationException>(() =>
            CreateHandler(dbContext, generator).HandleAsync(map.Id, ValidCreateRequest()));

        Assert.Equal("map_version_not_draft", ex.Code);
        Assert.Empty(dbContext.Endpoints);
        Assert.Empty(generator.EndpointSuffixes);
    }

    [Fact]
    public async Task CreateEndpoint_ThrowsValidationException_WhenRequestInvalid()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();
        var generator = new FakeCodeGenerator();

        var request = ValidCreateRequest() with { PositionTolerance = 0 };

        await Assert.ThrowsAsync<FluentValidation.ValidationException>(() =>
            CreateHandler(dbContext, generator).HandleAsync(map.Id, request));
        Assert.Empty(dbContext.Endpoints);
        Assert.Empty(generator.EndpointSuffixes);
    }

    /* ------------------------------------------------------------ Validators */

    public static TheoryData<CreateEndpointRequest, string> InvalidCreateRequests => new()
    {
        { ValidCreateRequest() with { Name = "" }, nameof(CreateEndpointRequest.Name) },
        { ValidCreateRequest() with { Name = "   " }, nameof(CreateEndpointRequest.Name) },
        { ValidCreateRequest() with { Name = new string('a', 98) }, nameof(CreateEndpointRequest.Name) },
        { ValidCreateRequest() with { EndpointType = "" }, nameof(CreateEndpointRequest.EndpointType) },
        { ValidCreateRequest() with { EndpointType = "SHELF" }, nameof(CreateEndpointRequest.EndpointType) },
        { ValidCreateRequest() with { X = double.NaN }, nameof(CreateEndpointRequest.X) },
        { ValidCreateRequest() with { Y = double.PositiveInfinity }, nameof(CreateEndpointRequest.Y) },
        { ValidCreateRequest() with { Yaw = 3.2 }, nameof(CreateEndpointRequest.Yaw) },
        { ValidCreateRequest() with { Yaw = -3.2 }, nameof(CreateEndpointRequest.Yaw) },
        { ValidCreateRequest() with { PositionTolerance = 0 }, nameof(CreateEndpointRequest.PositionTolerance) },
        { ValidCreateRequest() with { PositionTolerance = -0.1 }, nameof(CreateEndpointRequest.PositionTolerance) },
        { ValidCreateRequest() with { PositionTolerance = double.PositiveInfinity }, nameof(CreateEndpointRequest.PositionTolerance) },
        { ValidCreateRequest() with { YawTolerance = 0 }, nameof(CreateEndpointRequest.YawTolerance) },
        { ValidCreateRequest() with { YawTolerance = 3.2 }, nameof(CreateEndpointRequest.YawTolerance) },
    };

    [Theory]
    [MemberData(nameof(InvalidCreateRequests))]
    public void CreateEndpointValidator_RejectsInvalidField(CreateEndpointRequest request, string propertyName)
    {
        var result = new CreateEndpointValidator().Validate(request);

        Assert.False(result.IsValid);
        Assert.Contains(result.Errors, e => e.PropertyName == propertyName);
    }

    [Fact]
    public void CreateEndpointValidator_AcceptsBoundaryValues()
    {
        var request = ValidCreateRequest() with
        {
            Name = new string('a', 97),
            Yaw = Math.PI,
            YawTolerance = Math.PI,
            X = -5,
            Y = 0
        };

        Assert.True(new CreateEndpointValidator().Validate(request).IsValid);
        Assert.True(new CreateEndpointValidator().Validate(request with { Yaw = -Math.PI }).IsValid);
    }

    [Fact]
    public void CreateEndpointValidator_AcceptsEveryEndpointType()
    {
        foreach (var type in Enum.GetNames<EndpointType>())
        {
            Assert.True(new CreateEndpointValidator().Validate(ValidCreateRequest(type)).IsValid, type);
        }
    }

    [Fact]
    public void UpdateEndpointValidator_RejectsInvalidFields()
    {
        var validator = new UpdateEndpointValidator();

        Assert.True(validator.Validate(ValidUpdateRequest()).IsValid);
        Assert.False(validator.Validate(ValidUpdateRequest() with { Name = " " }).IsValid);
        Assert.False(validator.Validate(ValidUpdateRequest() with { Name = new string('a', 256) }).IsValid);
        Assert.False(validator.Validate(ValidUpdateRequest("UNKNOWN")).IsValid);
        Assert.False(validator.Validate(ValidUpdateRequest() with { Yaw = 4 }).IsValid);
        Assert.False(validator.Validate(ValidUpdateRequest() with { PositionTolerance = 0 }).IsValid);
        Assert.False(validator.Validate(ValidUpdateRequest() with { YawTolerance = 0 }).IsValid);
        Assert.False(validator.Validate(ValidUpdateRequest() with { X = double.NaN }).IsValid);
    }

    /* ------------------------------------------------------------ GetEndpoint */

    [Fact]
    public async Task GetEndpoints_ReturnsOnlyEndpointsOfMap_OrderedByCode()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        var otherMap = AddMap(dbContext);
        AddEndpoint(dbContext, map.Id, EndpointType.WAYPOINT, "EP-SHELF-A");
        AddEndpoint(dbContext, map.Id, EndpointType.CHARGER, "EP-CHARGER-1");
        AddEndpoint(dbContext, otherMap.Id, EndpointType.WAYPOINT, "EP-DOCK-1");
        await dbContext.SaveChangesAsync();

        var response = await new GetEndpointHandler(dbContext).GetByMapVersionIdAsync(map.Id);

        Assert.Equal(["EP-CHARGER-1", "EP-SHELF-A"], response.Select(e => e.Code));
        Assert.All(response, e => Assert.Equal(map.Id, e.MapVersionId));
    }

    [Fact]
    public async Task GetEndpoints_ReturnsEmpty_WhenMapHasNoEndpoints()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext, MapStatus.PUBLISHED);
        await dbContext.SaveChangesAsync();

        var response = await new GetEndpointHandler(dbContext).GetByMapVersionIdAsync(map.Id);

        Assert.Empty(response);
    }

    [Fact]
    public async Task GetEndpoints_ThrowsNotFound_WhenMapVersionMissing()
    {
        using var dbContext = CreateDbContext();

        var ex = await Assert.ThrowsAsync<NotFoundException>(() =>
            new GetEndpointHandler(dbContext).GetByMapVersionIdAsync(Guid.NewGuid()));

        Assert.Equal("map_version_not_found", ex.Code);
    }

    [Fact]
    public async Task GetEndpointById_ReturnsEndpoint()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        var endpoint = AddEndpoint(dbContext, map.Id, EndpointType.WAYPOINT, "EP-OUTBOUND-01");
        await dbContext.SaveChangesAsync();

        var response = await new GetEndpointHandler(dbContext).GetByIdAsync(endpoint.Id);

        Assert.Equal(endpoint.Id, response.Id);
        Assert.Equal("EP-OUTBOUND-01", response.Code);
        Assert.Equal("WAYPOINT", response.EndpointType);
    }

    [Fact]
    public async Task GetEndpointById_ThrowsNotFound_WhenMissing()
    {
        using var dbContext = CreateDbContext();

        var ex = await Assert.ThrowsAsync<NotFoundException>(() =>
            new GetEndpointHandler(dbContext).GetByIdAsync(Guid.NewGuid()));

        Assert.Equal("endpoint_not_found", ex.Code);
    }

    /* ------------------------------------------------------------ UpdateEndpoint */

    [Fact]
    public async Task UpdateEndpoint_UpdatesFields_AndKeepsCode()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        var endpoint = AddEndpoint(dbContext, map.Id, EndpointType.WAYPOINT, "EP-DOCK-1");
        await dbContext.SaveChangesAsync();

        var response = await UpdateHandler(dbContext).HandleAsync(endpoint.Id, ValidUpdateRequest("CHARGER"));

        Assert.Equal("EP-DOCK-1", response.Code);
        Assert.Equal("Renamed", response.Name);
        Assert.Equal("CHARGER", response.EndpointType);
        Assert.Equal(20, response.X);
        Assert.Equal(30, response.Y);
        Assert.Equal(-1.0, response.Yaw); // a type with a heading (parking / charger / queue) keeps it
        Assert.Equal(0.15, response.PositionTolerance);
        Assert.Equal(0.3, response.YawTolerance);
        Assert.False(response.IsEnabled);

        var saved = await dbContext.Endpoints.SingleAsync();
        Assert.Equal("EP-DOCK-1", saved.Code);
        Assert.Equal("Renamed", saved.Name);
        Assert.Equal(EndpointType.CHARGER, saved.EndpointType);
        Assert.Equal(20, saved.X);
        Assert.False(saved.IsEnabled);
    }

    [Fact]
    public async Task UpdateEndpoint_ThrowsNotFound_WhenEndpointMissing()
    {
        using var dbContext = CreateDbContext();

        var ex = await Assert.ThrowsAsync<NotFoundException>(() =>
            UpdateHandler(dbContext).HandleAsync(Guid.NewGuid(), ValidUpdateRequest()));

        Assert.Equal("endpoint_not_found", ex.Code);
    }

    [Fact]
    public async Task UpdateEndpoint_ThrowsNotFound_WhenMapVersionMissing()
    {
        using var dbContext = CreateDbContext();
        var endpoint = AddEndpoint(dbContext, Guid.NewGuid(), EndpointType.WAYPOINT, "EP-DOCK-1");
        await dbContext.SaveChangesAsync();

        var ex = await Assert.ThrowsAsync<NotFoundException>(() =>
            UpdateHandler(dbContext).HandleAsync(endpoint.Id, ValidUpdateRequest()));

        Assert.Equal("map_version_not_found", ex.Code);
    }

    [Theory]
    [InlineData(MapStatus.PUBLISHED)]
    [InlineData(MapStatus.ARCHIVED)]
    public async Task UpdateEndpoint_ThrowsDomainValidation_WhenMapNotDraft(MapStatus status)
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext, status);
        var endpoint = AddEndpoint(dbContext, map.Id, EndpointType.WAYPOINT, "EP-DOCK-1");
        await dbContext.SaveChangesAsync();

        var ex = await Assert.ThrowsAsync<DomainValidationException>(() =>
            UpdateHandler(dbContext).HandleAsync(endpoint.Id, ValidUpdateRequest()));

        Assert.Equal("map_version_not_draft", ex.Code);
        var saved = await dbContext.Endpoints.AsNoTracking().SingleAsync();
        Assert.Equal("EP-DOCK-1", saved.Name);
    }

    [Fact]
    public async Task UpdateEndpoint_ThrowsValidationException_WhenRequestInvalid()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        var endpoint = AddEndpoint(dbContext, map.Id, EndpointType.WAYPOINT, "EP-DOCK-1");
        await dbContext.SaveChangesAsync();

        await Assert.ThrowsAsync<FluentValidation.ValidationException>(() =>
            UpdateHandler(dbContext).HandleAsync(endpoint.Id, ValidUpdateRequest() with { YawTolerance = -1 }));
    }

    // ---- Report 5 unit test cases NAV-03 UTCID02, UTCID03, UTCID05: which endpoint types keep their heading ----

    [Fact]
    public async Task CreateEndpoint_ParkKeepsTheYawAndYawToleranceSent()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();

        var response = await CreateHandler(dbContext).HandleAsync(map.Id, ValidCreateRequest("PARK"));

        Assert.Equal("PARK", response.EndpointType);
        Assert.Equal(1.57, response.Yaw);
        Assert.Equal(0.2, response.YawTolerance);
        var saved = await dbContext.Endpoints.SingleAsync();
        Assert.Equal(1.57, saved.Yaw);
        Assert.Equal(0.2, saved.YawTolerance);
    }

    [Fact]
    public async Task CreateEndpoint_QueueKeepsTheLargestAllowedYawAndYawTolerance()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        await dbContext.SaveChangesAsync();
        var request = ValidCreateRequest("QUEUE") with { Yaw = Math.PI, YawTolerance = Math.PI };

        var response = await CreateHandler(dbContext).HandleAsync(map.Id, request);

        Assert.Equal("QUEUE", response.EndpointType);
        Assert.Equal(Math.PI, response.Yaw);
        Assert.Equal(Math.PI, response.YawTolerance);
        var saved = await dbContext.Endpoints.SingleAsync();
        Assert.Equal(Math.PI, saved.Yaw);
        Assert.Equal(Math.PI, saved.YawTolerance);
    }

    [Fact]
    public async Task UpdateEndpoint_ParkChangedToWaypointLosesItsHeading()
    {
        using var dbContext = CreateDbContext();
        var map = AddMap(dbContext);
        var endpoint = AddEndpoint(dbContext, map.Id, EndpointType.PARK, "EP-PARK-1");
        endpoint.Yaw = 1.0;
        endpoint.YawTolerance = 0.35;
        await dbContext.SaveChangesAsync();
        var request = ValidUpdateRequest("WAYPOINT") with { Yaw = 1.0, YawTolerance = 0.35 };

        var response = await UpdateHandler(dbContext).HandleAsync(endpoint.Id, request);

        Assert.Equal("WAYPOINT", response.EndpointType);
        Assert.Equal(0, response.Yaw);
        Assert.Equal(Math.PI, response.YawTolerance);
        var saved = await dbContext.Endpoints.SingleAsync();
        Assert.Equal(0, saved.Yaw);
        Assert.Equal(Math.PI, saved.YawTolerance);
    }
}
