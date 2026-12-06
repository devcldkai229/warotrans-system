using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Features.RobotControl;
using WaroTrans.Fleet.Persistence;
using WaroTrans.IntegrationTests.Identity;
using WaroTrans.IntegrationTests.Infrastructure;
using WaroTrans.IntegrationTests.Transportation;

namespace WaroTrans.IntegrationTests.Fleet.RobotControl;

/// <summary>
/// FLT-09 step back (distance window and the robot states that refuse it) and FLT-08 heading required on a navigate goal
/// (decided from the endpoint the goal sits on), through the real HTTP routes, PostgreSQL and the captured MQTT publisher.
/// </summary>
[Collection(IntegrationCollection.Name)]
public sealed class StepBackAndHeadingEndpointTests(WaroTransWebApplicationFactory factory) : IntegrationTestBase(factory)
{
    private CapturingMqttRobotCommandPublisher Mqtt => Factory.Services.GetRequiredService<CapturingMqttRobotCommandPublisher>();

    private async Task<(Guid Id, string Code)> SeedRobotAsync(bool online = true, Guid? mapVersionId = null, Action<Robot>? change = null)
    {
        await using var scope = Factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FleetDbContext>();
        var code = "RBT-" + Guid.NewGuid().ToString("N")[..6].ToUpperInvariant();
        var robot = Robot.Register(Guid.NewGuid(), mapVersionId ?? Guid.NewGuid(), code, "R", DateTimeOffset.UtcNow);
        robot.IsOnline = online;
        // The connectivity monitor (1 s tick, 2 s timeout in tests) turns an online robot without a heartbeat OFFLINE mid-test.
        robot.LastHeartbeatAt = online ? DateTimeOffset.UtcNow.AddHours(1) : null;
        robot.Status = online ? RobotStatus.AVAILABLE : RobotStatus.OFFLINE;
        change?.Invoke(robot);
        db.Robots.Add(robot);
        await db.SaveChangesAsync();
        return (robot.Id, code);
    }

    // ------------------------------------------------------------------ FLT-09 step back

    [Theory]
    [InlineData(0.20)]
    [InlineData(0.50)]
    public async Task Step_back_inside_the_window_sends_a_slow_STEP_BACK(double distance)
    {
        var (robot, code) = await SeedRobotAsync();

        var response = await Client.PostAsJsonAsync($"/api/fleet/robots/{robot}/commands/step-back", new { distanceMeters = distance });

        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        var commandId = body.GetProperty("commandId").GetGuid();
        var sent = Assert.Single(Mqtt.Published, m => m.RobotCode == code && m.Type == "STEP_BACK");
        Assert.Equal(commandId, sent.CommandId);
        Assert.Equal(distance, sent.Payload.GetProperty("distanceM").GetDouble(), 3);
        Assert.Equal(RobotControlService.StepBackSpeedMps, sent.Payload.GetProperty("speedMps").GetDouble(), 3);
    }

    [Fact]
    public async Task Step_back_longer_than_the_window_is_refused_and_nothing_is_sent()
    {
        var (robot, code) = await SeedRobotAsync();

        var response = await Client.PostAsJsonAsync($"/api/fleet/robots/{robot}/commands/step-back", new { distanceMeters = 0.51 });

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("step_back_distance_invalid", await response.ReadErrorCodeAsync());
        Assert.DoesNotContain(Mqtt.Published, m => m.RobotCode == code);
    }

    [Fact]
    public async Task Step_back_is_refused_for_an_offline_robot()
    {
        var (robot, code) = await SeedRobotAsync(online: false);

        var response = await Client.PostAsJsonAsync($"/api/fleet/robots/{robot}/commands/step-back", new { distanceMeters = 0.20 });

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal("robot_offline", await response.ReadErrorCodeAsync());
        Assert.DoesNotContain(Mqtt.Published, m => m.RobotCode == code);
    }

    [Fact]
    public async Task Step_back_is_refused_while_the_robot_holds_motion()
    {
        var (robot, code) = await SeedRobotAsync(change: r => r.MotionHeld = true);

        var response = await Client.PostAsJsonAsync($"/api/fleet/robots/{robot}/commands/step-back", new { distanceMeters = 0.20 });

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal("robot_motion_held", await response.ReadErrorCodeAsync());
        Assert.DoesNotContain(Mqtt.Published, m => m.RobotCode == code);
    }

    [Fact]
    public async Task Step_back_is_refused_while_the_robot_runs_a_command()
    {
        var (robot, code) = await SeedRobotAsync(change: r => { r.CurrentCommandId = Guid.NewGuid(); r.Status = RobotStatus.EXECUTING; });

        var response = await Client.PostAsJsonAsync($"/api/fleet/robots/{robot}/commands/step-back", new { distanceMeters = 0.20 });

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal("robot_busy", await response.ReadErrorCodeAsync());
        Assert.DoesNotContain(Mqtt.Published, m => m.RobotCode == code);
    }

    // ------------------------------------------------------------------ FLT-08 heading required

    private static async Task<Guid> AddEndpointAsync(HttpClient client, Guid mapId, string name, string type, double x, double y)
    {
        var response = await client.PostAsJsonAsync($"/api/navigation/maps/{mapId}/endpoints", new
        {
            name, endpointType = type, x, y, yaw = 0.0, positionTolerance = 0.1, yawTolerance = 0.2
        });
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    /// <summary>A map of its own with a parking spot (3,4), a charger (5,6) and a shelf waypoint (1,2).</summary>
    private async Task<Guid> SeedMapAsync()
    {
        var seed = await TransportRequestScenario.SeedAsync(Factory.Services, Client, "CTN-" + Guid.NewGuid().ToString("N")[..8]);
        var map = await Client.PostAsJsonAsync($"/api/navigation/warehouses/{seed.WarehouseId}/maps",
            new { name = "Heading map", mapUri = "http://storage/heading.yaml", resolution = 0.05, originX = 0, originY = 0, originYaw = 0 });
        map.EnsureSuccessStatusCode();
        var mapId = (await map.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
        await AddEndpointAsync(Client, mapId, "Parking B", "PARK", 3.0, 4.0);
        await AddEndpointAsync(Client, mapId, "Charge", "CHARGER", 5.0, 6.0);
        await AddEndpointAsync(Client, mapId, "Shelf A1", "WAYPOINT", 1.0, 2.0);
        return mapId;
    }

    private async Task<JsonElement> NavigateAsync(Guid robot, string code, object body)
    {
        var response = await Client.PostAsJsonAsync($"/api/fleet/robots/{robot}/commands/navigate", body);
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        return Assert.Single(Mqtt.Published, m => m.RobotCode == code && m.Type == "NAVIGATE_TO_POSE").Payload;
    }

    [Fact]
    public async Task A_goal_on_a_parking_endpoint_needs_the_heading()
    {
        var map = await SeedMapAsync();
        var (robot, code) = await SeedRobotAsync(mapVersionId: map);

        var payload = await NavigateAsync(robot, code, new { x = 3.0, y = 4.0, yaw = 0.0 });

        Assert.True(payload.GetProperty("headingRequired").GetBoolean());
    }

    [Fact]
    public async Task A_goal_4_cm_from_a_charger_still_needs_the_heading()
    {
        var map = await SeedMapAsync();
        var (robot, code) = await SeedRobotAsync(mapVersionId: map);

        var payload = await NavigateAsync(robot, code, new { x = 5.04, y = 6.0, yaw = 0.0 });

        Assert.True(payload.GetProperty("headingRequired").GetBoolean());
    }

    [Fact]
    public async Task A_goal_on_a_waypoint_endpoint_needs_no_heading()
    {
        var map = await SeedMapAsync();
        var (robot, code) = await SeedRobotAsync(mapVersionId: map);

        var payload = await NavigateAsync(robot, code, new { x = 1.0, y = 2.0, yaw = 0.0 });

        Assert.False(payload.GetProperty("headingRequired").GetBoolean());
    }

    [Fact]
    public async Task A_goal_6_cm_from_every_endpoint_is_free_floor_and_needs_no_heading()
    {
        var map = await SeedMapAsync();
        var (robot, code) = await SeedRobotAsync(mapVersionId: map);

        var payload = await NavigateAsync(robot, code, new { x = 3.06, y = 4.0, yaw = 0.0 });

        Assert.False(payload.GetProperty("headingRequired").GetBoolean());
    }

    [Fact]
    public async Task A_heading_flag_sent_by_the_caller_wins_over_the_endpoint_type()
    {
        var map = await SeedMapAsync();
        var (robot, code) = await SeedRobotAsync(mapVersionId: map);

        var payload = await NavigateAsync(robot, code, new { x = 3.0, y = 4.0, yaw = 0.0, headingRequired = false });

        Assert.False(payload.GetProperty("headingRequired").GetBoolean());
    }

    [Fact]
    public async Task A_robot_without_a_readable_map_leaves_the_heading_to_its_own_setting()
    {
        var (robot, code) = await SeedRobotAsync(mapVersionId: Guid.Empty);

        var payload = await NavigateAsync(robot, code, new { x = 3.0, y = 4.0, yaw = 0.0 });

        Assert.True(!payload.TryGetProperty("headingRequired", out var heading) || heading.ValueKind == JsonValueKind.Null);
    }
}
