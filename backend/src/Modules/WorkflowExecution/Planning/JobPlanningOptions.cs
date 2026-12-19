namespace WaroTrans.WorkflowExecution.Planning;

public sealed class JobPlanningOptions
{
    public const string SectionName = "JobPlanning";

    /// <summary>
    /// The most Containers any capacity can say. The trip size itself comes from the largest robot on the map. A robot
    /// does not count what is on it: the system enforces its limit when planning trips, dispatching and confirming pickups.
    /// </summary>
    public const int HardMaxContainersPerRobot = WaroTrans.BuildingBlocks.RobotLoad.MaxContainers;

    /// <summary>
    /// Optional: a smaller trip than the robots could carry. Null (the default) means a trip is as large as the
    /// capacity of the largest robot on the map (FL-03).
    /// </summary>
    public int? MaxContainersPerJob { get; set; }
}
