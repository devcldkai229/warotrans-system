using WaroTrans.WorkflowExecution.Entities;
using WaroTrans.WorkflowExecution.Enums;
using WaroTrans.WorkflowExecution.Execution;

namespace WaroTrans.UnitTests.WorkflowExecution.Execution;

/// <summary>Lab V032 2026-12-02: staff pressed STOP on the phone and the Job was counted as failed by its robot.</summary>
public sealed class OperatorStopPolicyTests
{
    [Fact]
    public void A_job_paused_because_a_person_stopped_its_robot_is_not_a_robot_fault()
    {
        var job = new Job { Status = JobStatus.PAUSED, FailureCode = JobExecutionEngine.RobotStoppedByOperatorCode };
        Assert.False(JobActionPolicy.StoppedByRobotFault(job));
        Assert.Null(JobActionPolicy.RobotFaultReason(job, isAdministrator: false));
    }

    [Fact]
    public void A_navigation_cancelled_by_anything_else_stays_a_robot_fault()
    {
        var job = new Job { Status = JobStatus.PAUSED, FailureCode = "NAVIGATION_CANCELED" };
        Assert.True(JobActionPolicy.StoppedByRobotFault(job));
        Assert.Equal("resume_robot_fault_admin_only", JobActionPolicy.RobotFaultReason(job, isAdministrator: false));
    }
}
