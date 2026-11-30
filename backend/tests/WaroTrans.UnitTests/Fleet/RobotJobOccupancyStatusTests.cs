using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.Exceptions;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Features.ProcessRobotCommandResult;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.UnitTests.Fleet;

/// <summary>
/// A robot holding any Job assignment must stay EXECUTING (unless MAINTENANCE/CHARGING/OFFLINE) even while waiting
/// between commands, paused, or in RECOVERY_REQUIRED; AVAILABLE means truly free of both Jobs and commands.
/// </summary>
public class RobotJobOccupancyStatusTests
{
    private static Robot AvailableRobot()
    {
        var now = DateTimeOffset.UtcNow;
        var robot = Robot.Register(Guid.NewGuid(), Guid.NewGuid(), "RBT-002", "Robot 02", now);
        robot.TryApplyHeartbeat(Guid.NewGuid(), 1, now, now, out _);
        robot.PutInService(now);
        return robot;
    }

    [Fact]
    public void Assigning_job_switches_available_robot_to_executing_and_releasing_returns_available()
    {
        var robot = AvailableRobot();
        var now = DateTimeOffset.UtcNow;

        Assert.True(robot.SyncJobOccupancy(hasAssignedJob: true, now));
        Assert.Equal(RobotStatus.EXECUTING, robot.Status);

        Assert.True(robot.SyncJobOccupancy(hasAssignedJob: false, now.AddSeconds(5)));
        Assert.Equal(RobotStatus.AVAILABLE, robot.Status);
    }

    [Fact]
    public void Releasing_job_keeps_executing_while_a_command_is_still_running()
    {
        var robot = AvailableRobot();
        var now = DateTimeOffset.UtcNow;
        robot.MarkExecuting(Guid.NewGuid(), now);

        Assert.False(robot.SyncJobOccupancy(hasAssignedJob: false, now.AddSeconds(1)));
        Assert.Equal(RobotStatus.EXECUTING, robot.Status);
    }

    [Theory]
    [InlineData(RobotStatus.MAINTENANCE)]
    [InlineData(RobotStatus.CHARGING)]
    public void Job_occupancy_never_overrides_maintenance_or_charging(RobotStatus protectedStatus)
    {
        var robot = AvailableRobot();
        robot.Status = protectedStatus;

        Assert.False(robot.SyncJobOccupancy(hasAssignedJob: true, DateTimeOffset.UtcNow));
        Assert.Equal(protectedStatus, robot.Status);

        Assert.False(robot.SyncJobOccupancy(hasAssignedJob: false, DateTimeOffset.UtcNow));
        Assert.Equal(protectedStatus, robot.Status);
    }

    [Fact]
    public void Finishing_command_while_holding_job_clears_command_but_stays_executing()
    {
        var robot = AvailableRobot();
        var now = DateTimeOffset.UtcNow;
        robot.MarkExecuting(Guid.NewGuid(), now);

        robot.MarkAvailable(now.AddSeconds(10), hasAssignedJob: true);

        Assert.Null(robot.CurrentCommandId);
        Assert.Equal(RobotStatus.EXECUTING, robot.Status);

        robot.MarkAvailable(now.AddSeconds(20), hasAssignedJob: false);
        Assert.Equal(RobotStatus.AVAILABLE, robot.Status);
    }

    [Fact]
    public void Next_navigate_command_in_same_job_keeps_executing_without_blinking_to_reserved()
    {
        var robot = AvailableRobot();
        var now = DateTimeOffset.UtcNow;
        robot.SyncJobOccupancy(hasAssignedJob: true, now);

        var cmdId = Guid.NewGuid();
        robot.ReserveForCommand(cmdId, now.AddSeconds(1));

        Assert.Equal(RobotStatus.EXECUTING, robot.Status);
        Assert.Equal(cmdId, robot.CurrentCommandId);
    }

    [Fact]
    public void Charging_during_assigned_job_is_allowed_when_standing_still_and_returns_executing_if_job_remains()
    {
        var robot = AvailableRobot();
        var now = DateTimeOffset.UtcNow;
        robot.SyncJobOccupancy(hasAssignedJob: true, now);

        // Outside a charging Job, an EXECUTING robot cannot be plugged in.
        Assert.Throws<ConflictException>(() => robot.StartCharging(now));

        // Inside a charging Job, standing still (no CurrentCommandId) may start charging.
        robot.StartCharging(now, allowAssignedJob: true);
        Assert.Equal(RobotStatus.CHARGING, robot.Status);

        robot.EndCharging(now.AddMinutes(5), hasAssignedJob: true);
        Assert.Equal(RobotStatus.EXECUTING, robot.Status);
    }

    [Fact]
    public async Task Command_result_keeps_robot_executing_while_assigned_job_exists()
    {
        var options = new DbContextOptionsBuilder<FleetDbContext>()
            .UseInMemoryDatabase($"fleet-occupancy-{Guid.NewGuid()}")
            .Options;

        await using var db = new FleetDbContext(options);
        var now = DateTimeOffset.UtcNow;
        var robot = AvailableRobot();
        var cmdId = Guid.NewGuid();
        var cmd = RobotCommand.CreateControl(
            robot.Id,
            cmdId,
            RobotCommandType.NAVIGATE_TO_POSE,
            "{}",
            now);
        cmd.TryApplyAck(true, null, now);
        robot.MarkExecuting(cmdId, now);

        db.Robots.Add(robot);
        db.RobotCommands.Add(cmd);
        await db.SaveChangesAsync();

        var work = new StubWorkQuery(hasAssignedJob: true);
        var handler = new ProcessRobotCommandResultHandler(
            db,
            new NullEventPublisher(),
            new TrafficCoordinator(new TrafficReadySignal()),
            shadowMoverGuard: null,
            NullLogger<ProcessRobotCommandResultHandler>.Instance,
            work: work);

        await handler.HandleAsync(
            new RobotCommandResultMessage
            {
                SchemaVersion = 1,
                MessageId = Guid.NewGuid(),
                CommandId = cmdId,
                RobotCode = robot.Code,
                Outcome = RobotCommandOutcomes.Succeeded,
                SentAt = now.AddSeconds(5)
            },
            CancellationToken.None);

        var updated = await db.Robots.AsNoTracking().SingleAsync(r => r.Id == robot.Id);
        Assert.Null(updated.CurrentCommandId);
        Assert.Equal(RobotStatus.EXECUTING, updated.Status);
    }

    private sealed class StubWorkQuery(bool hasAssignedJob) : IRobotWorkQuery
    {
        public Task<bool> HasActiveJobAsync(Guid robotId, CancellationToken cancellationToken = default) =>
            Task.FromResult(hasAssignedJob);

        public Task<bool> HasAssignedJobAsync(Guid robotId, CancellationToken cancellationToken = default) =>
            Task.FromResult(hasAssignedJob);
    }

    private sealed class NullEventPublisher : IIntegrationEventPublisher
    {
        public Task PublishAsync<TEvent>(TEvent integrationEvent, CancellationToken cancellationToken = default)
            where TEvent : IIntegrationEvent => Task.CompletedTask;
    }
}
