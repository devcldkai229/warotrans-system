using Microsoft.AspNetCore.Http;
using WaroTrans.EvidenceBridge.Contracts;
using WaroTrans.Fleet.Contracts;
using WaroTrans.Host.Diagnostics;
using WaroTrans.WorkflowExecution.Contracts;

namespace WaroTrans.UnitTests.Host;

/// <summary>
/// Deployment guard (design §11.2): a Host restart or runtime stop may go ahead only when dispatch is frozen, no job
/// moves or holds cargo, no recovery is open, every robot is idle and the camera footage has reached the cloud.
/// </summary>
public sealed class DeploymentReadinessTests
{
    private static readonly DispatchFreezeState Frozen = new(true, "deploy", "admin", DateTimeOffset.UnixEpoch);
    private static readonly WorkSafetySummary Idle = new([], 0, 0, 0);
    private static readonly EvidenceUploadBacklog Uploaded = new(0, 0, 0, [], null);

    private static RobotDeploymentState Robot(string code, string? reason = null) =>
        new(code, true, true, "IDLE", null, false, false, [], DateTimeOffset.UnixEpoch, reason is null, reason);

    [Fact]
    public void An_idle_frozen_fleet_with_everything_uploaded_is_ready()
    {
        var blockers = DeploymentEndpoints.Blockers(Frozen, Idle, [Robot("RBT-001"), Robot("RBT-002")], Uploaded, false);
        Assert.Empty(blockers);
    }

    [Fact]
    public void Dispatch_must_be_frozen_first()
    {
        var blockers = DeploymentEndpoints.Blockers(Frozen with { Frozen = false }, Idle, [], Uploaded, false);
        Assert.Equal(["dispatch_not_frozen"], blockers);
    }

    [Fact]
    public void Active_jobs_cargo_and_open_recoveries_block()
    {
        var work = new WorkSafetySummary(
            [new ActiveJobSummary("JOB-1", "RUNNING", ["RBT-001"], 1)], QueuedJobs: 3, OnboardContainers: 1, OpenRecoveryCases: 1);
        var blockers = DeploymentEndpoints.Blockers(Frozen, work, [Robot("RBT-001")], Uploaded, false);
        Assert.Contains("job_active:JOB-1:RUNNING", blockers);
        Assert.Contains("cargo_onboard:1", blockers);
        Assert.Contains("recovery_open:1", blockers);
        // Queued jobs wait for the freeze to lift; they do not hold anything physical.
        Assert.DoesNotContain(blockers, b => b.StartsWith("queued", StringComparison.Ordinal));
    }

    [Fact]
    public void A_robot_with_motion_or_a_command_in_flight_blocks()
    {
        var blockers = DeploymentEndpoints.Blockers(
            Frozen, Idle, [Robot("RBT-001", "navigating"), Robot("RBT-002", "command_in_flight")], Uploaded, false);
        Assert.Equal(["robot_not_safe:RBT-001:navigating", "robot_not_safe:RBT-002:command_in_flight"], blockers);
    }

    [Fact]
    public void Open_recordings_and_pending_uploads_block_unless_the_operator_accepts_the_backlog()
    {
        var backlog = new EvidenceUploadBacklog(1, 0, 4, [], null);
        Assert.Equal(["recording_open:1", "upload_pending:4"], DeploymentEndpoints.Blockers(Frozen, Idle, [], backlog, false));
        Assert.Empty(DeploymentEndpoints.Blockers(Frozen, Idle, [], backlog, allowEvidenceBacklog: true));
    }

    [Fact]
    public void An_unreachable_recorder_is_not_read_as_nothing_pending()
    {
        var unknown = new EvidenceUploadBacklog(0, 0, 0, [], "recorder_unreachable");
        Assert.Equal(["evidence_unknown:recorder_unreachable"], DeploymentEndpoints.Blockers(Frozen, Idle, [], unknown, false));
    }

    [Fact]
    public async Task The_freeze_filter_refuses_new_work_with_409()
    {
        var filter = new DispatchFreezeFilter(new StubFreeze(frozen: true));
        var context = new DefaultEndpointFilterInvocationContext(new DefaultHttpContext());
        var called = false;
        var result = await filter.InvokeAsync(context, _ => { called = true; return ValueTask.FromResult<object?>(Results.Ok()); });

        Assert.False(called);
        var status = Assert.IsAssignableFrom<IStatusCodeHttpResult>(result);
        Assert.Equal(StatusCodes.Status409Conflict, status.StatusCode);
    }

    [Fact]
    public async Task Without_a_freeze_the_request_goes_through()
    {
        var filter = new DispatchFreezeFilter(new StubFreeze(frozen: false));
        var context = new DefaultEndpointFilterInvocationContext(new DefaultHttpContext());
        var called = false;
        await filter.InvokeAsync(context, _ => { called = true; return ValueTask.FromResult<object?>(Results.Ok()); });
        Assert.True(called);
    }

    private sealed class StubFreeze(bool frozen) : IDispatchFreeze
    {
        private readonly DispatchFreezeState _state = new(frozen, null, null, null);

        public Task<DispatchFreezeState> GetAsync(CancellationToken cancellationToken = default) => Task.FromResult(_state);

        public Task<bool> IsFrozenAsync(CancellationToken cancellationToken = default) => Task.FromResult(frozen);

        public Task<DispatchFreezeState> SetAsync(bool f, string? reason, string setBy, CancellationToken cancellationToken = default) =>
            Task.FromResult(_state);
    }
}
