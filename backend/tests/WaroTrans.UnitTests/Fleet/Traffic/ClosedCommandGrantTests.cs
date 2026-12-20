using System.Collections.Immutable;
using System.Reflection;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using WaroTrans.BuildingBlocks.Abstractions;
using WaroTrans.BuildingBlocks.IntegrationEvents;
using WaroTrans.BuildingBlocks.Mqtt.Messages;
using WaroTrans.Fleet.Entities;
using WaroTrans.Fleet.Enums;
using WaroTrans.Fleet.Features.ProcessRobotCommandResult;
using WaroTrans.Fleet.IntegrationEvents;
using WaroTrans.Fleet.Persistence;
using WaroTrans.Fleet.Traffic;

namespace WaroTrans.UnitTests.Fleet.Traffic;

/// <summary>
/// Prod 2026-12-20: the robot sends NAVIGATE=CANCELED and CANCEL=SUCCEEDED within a millisecond. When the CANCEL result was
/// handled first the NAVIGATE closed without giving its traffic grant back: every later move was refused
/// AUTHORITY_ALREADY_HELD. Whichever result comes first, the grant ends once.
/// </summary>
public class ClosedCommandGrantTests
{
    // ------------------------------------------------------------------ the state

    private readonly FakeTimeProvider _clock = new();
    private readonly Guid _robot = Guid.NewGuid();
    private readonly Guid _command = Guid.NewGuid();
    private readonly SemanticTrafficPolicy _policy = new(
        "fp-closed", Guid.NewGuid(), "MAP-CLOSED", CellSizeMeters: 0.10, HorizonMeters: 20.0,
        FootprintHalfLength: 0.16, FootprintHalfWidth: 0.135, [], [], PathToleranceMeters: 0.10);

    private TrafficState Granted()
    {
        var state = new TrafficState(
            new TrafficOptions { Mode = TrafficCoordinatorMode.Semantic, EventLogCapacity = 64, AuthorityTtlSec = 30 }, _clock);
        state.BeginEpoch(1);
        Assert.True(state.BindSemanticPolicy(_policy).Ok);
        state.CompleteReconciliation([]);
        var poses = Enumerable.Range(0, 41).Select(i => new SemanticPlanPose(i * 0.05, 0, 0)).ToImmutableArray();
        Assert.True(state.AcquireSemanticPlan(new SemanticPlanProposeRequest(
            Guid.NewGuid(), _robot, "RBT-001", _policy.SemanticMapFingerprint, 1, poses, null, null, null,
            PlanHash: "h1", CommandId: _command)).Granted);
        return state;
    }

    [Fact]
    public void A_closed_command_gives_back_its_grant_and_the_robot_may_drive_again()
    {
        var state = Granted();
        Assert.Equal(_command, state.Snapshot().Robots.Single().ActiveCommandId);
        Assert.Equal("AUTHORITY_ALREADY_HELD", state.EnsureTracked(_robot, 0.5, 0, true).Reason);

        Assert.True(state.ReleaseClosedCommand(_robot, _command, 0.5, 0).Ok);

        var robot = state.Snapshot().Robots.Single();
        Assert.Null(robot.Authority);
        Assert.Null(robot.ActiveCommandId);
        Assert.Equal(TrafficRobotPhase.Idle, robot.Phase);
        Assert.NotEmpty(robot.OccupiedResourceIds); // what it stands on stays its own
        Assert.True(state.EnsureTracked(_robot, 0.5, 0, true).Ok);
    }

    [Fact]
    public void Another_commands_grant_is_left_alone()
    {
        var state = Granted();

        Assert.Equal("NOTHING_HELD", state.ReleaseClosedCommand(_robot, Guid.NewGuid(), 0.5, 0).Reason);
        Assert.Equal("NOTHING_HELD", state.ReleaseClosedCommand(Guid.NewGuid(), _command, 0.5, 0).Reason);

        Assert.NotNull(state.Snapshot().Robots.Single().Authority);
    }

    [Fact]
    public void A_quarantine_is_never_lifted_by_it()
    {
        var state = Granted();
        state.MarkBlocked(_robot, "ROBOT_FAULTED");

        Assert.Equal("NOTHING_HELD", state.ReleaseClosedCommand(_robot, _command, 0.5, 0).Reason);

        Assert.Equal(TrafficRobotPhase.Quarantined, state.Snapshot().Robots.Single().Phase);
    }

    // ------------------------------------------------------------------ the two results, in either order

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Whichever_result_comes_first_the_drive_ends_once(bool cancelResultFirst)
    {
        await using var db = new FleetDbContext(new DbContextOptionsBuilder<FleetDbContext>()
            .UseInMemoryDatabase($"closed-grant-{Guid.NewGuid()}").Options);
        var now = DateTimeOffset.UtcNow;
        var robot = Robot.Register(Guid.NewGuid(), Guid.NewGuid(), "RBT-001", "Robot 01", now);
        robot.TryApplyHeartbeat(Guid.NewGuid(), 1, now, now, out _);
        robot.PutInService(now);
        robot.LocalizationStatus = LocalizationStatus.LOCALIZED;
        robot.LastTelemetryAt = now;
        var stepId = Guid.NewGuid();
        var navigate = RobotCommand.CreateControl(robot.Id, Guid.NewGuid(), RobotCommandType.NAVIGATE_TO_POSE, "{}", now);
        navigate.JobStepId = stepId;
        navigate.TryApplyAck(true, null, now);
        robot.MarkExecuting(navigate.Id, now);
        var cancel = RobotCommand.CreateCancel(robot.Id, Guid.NewGuid(), navigate.Id, "{}", now, null, stepId);
        cancel.TryApplyAck(true, null, now);
        db.AddRange(robot, navigate, cancel);
        await db.SaveChangesAsync();

        var traffic = DispatchProxy.Create<ISegmentedTrafficCoordinator, RecordingTraffic>();
        var calls = ((RecordingTraffic)(object)traffic).Calls;
        var events = new RecordingEvents();
        var handler = new ProcessRobotCommandResultHandler(
            db, events, new TrafficCoordinator(new TrafficReadySignal()), shadowMoverGuard: null,
            NullLogger<ProcessRobotCommandResultHandler>.Instance,
            Options.Create(new TrafficOptions { Mode = TrafficCoordinatorMode.Semantic, PoseMaxAgeSec = 60 }),
            traffic);
        RobotCommandResultMessage Result(Guid id, string outcome, string? error) => new()
        {
            SchemaVersion = 1, MessageId = Guid.NewGuid(), CommandId = id, RobotCode = robot.Code, Outcome = outcome,
            ErrorCode = error, SentAt = now
        };
        var navigateResult = Result(navigate.Id, RobotCommandOutcomes.Canceled, "NAVIGATION_CANCELED");
        var cancelResult = Result(cancel.Id, RobotCommandOutcomes.Succeeded, null);

        foreach (var message in cancelResultFirst ? new[] { cancelResult, navigateResult } : [navigateResult, cancelResult])
        {
            await handler.HandleAsync(message, CancellationToken.None);
        }

        var completed = Assert.Single(calls, c => c.Method == nameof(ISegmentedTrafficCoordinator.CompleteRouteAsync));
        Assert.Equal(true, completed.Args[1]); // a clean stop, not a fault
        Assert.Equal(navigate.Id, completed.Args[5]);
        var ended = Assert.Single(events.Published.OfType<RobotCommandLifecycleChanged>(),
            e => e.CommandId == navigate.Id && e.Phase == RobotCommandLifecycleChanged.Phases.Result);
        Assert.Equal(RobotCommandOutcomes.Canceled, ended.Outcome);
        Assert.Equal("NAVIGATION_CANCELED", ended.ErrorCode);
        Assert.Null((await db.Robots.AsNoTracking().SingleAsync()).CurrentCommandId);
    }

    [Fact]
    public async Task A_cancel_that_failed_does_not_close_the_drive()
    {
        await using var db = new FleetDbContext(new DbContextOptionsBuilder<FleetDbContext>()
            .UseInMemoryDatabase($"closed-grant-{Guid.NewGuid()}").Options);
        var now = DateTimeOffset.UtcNow;
        var robot = Robot.Register(Guid.NewGuid(), Guid.NewGuid(), "RBT-001", "Robot 01", now);
        var navigate = RobotCommand.CreateControl(robot.Id, Guid.NewGuid(), RobotCommandType.NAVIGATE_TO_POSE, "{}", now);
        navigate.TryApplyAck(true, null, now);
        var cancel = RobotCommand.CreateCancel(robot.Id, Guid.NewGuid(), navigate.Id, "{}", now, null, null);
        cancel.TryApplyAck(true, null, now);
        db.AddRange(robot, navigate, cancel);
        await db.SaveChangesAsync();
        var handler = new ProcessRobotCommandResultHandler(
            db, new RecordingEvents(), new TrafficCoordinator(new TrafficReadySignal()), shadowMoverGuard: null,
            NullLogger<ProcessRobotCommandResultHandler>.Instance);

        await handler.HandleAsync(new RobotCommandResultMessage
        {
            SchemaVersion = 1, MessageId = Guid.NewGuid(), CommandId = cancel.Id, RobotCode = robot.Code,
            Outcome = RobotCommandOutcomes.Failed, ErrorCode = "CANCEL_INEFFECTIVE", SentAt = now
        }, CancellationToken.None);

        Assert.True((await db.RobotCommands.AsNoTracking().SingleAsync(c => c.Id == navigate.Id)).IsInFlight);
    }

    public class RecordingTraffic : DispatchProxy
    {
        public List<(string Method, object?[] Args)> Calls { get; } = [];

        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            Calls.Add((targetMethod!.Name, args ?? []));
            return targetMethod.ReturnType == typeof(Task<TrafficOpResult>) ? Task.FromResult(TrafficOpResult.Success()) : null;
        }
    }

    private sealed class RecordingEvents : IIntegrationEventPublisher
    {
        public List<object> Published { get; } = [];

        public Task PublishAsync<TEvent>(TEvent integrationEvent, CancellationToken cancellationToken = default)
            where TEvent : IIntegrationEvent
        {
            Published.Add(integrationEvent);
            return Task.CompletedTask;
        }
    }
}
