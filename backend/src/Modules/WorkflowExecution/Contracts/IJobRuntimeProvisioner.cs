namespace WaroTrans.WorkflowExecution.Contracts;

public interface IJobRuntimeProvisioner
{
    Task<ProvisionJobRuntimeResult> ProvisionAsync(
        TransportRequestExecutionSnapshot request,
        IReadOnlyList<JobBatchPlan> batches,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// New Jobs of the same request for containers whose earlier Job failed at the quality inspection: a robot fetches them
    /// there and carries them on. Runs the published <see cref="InspectionRedelivery.WorkflowCode"/> without a second
    /// inspection. Same batch keys: same Jobs.
    /// </summary>
    /// <param name="request">The snapshot of only those containers; its WorkflowId is replaced.</param>
    Task<ProvisionJobRuntimeResult> ProvisionInspectionRedeliveryAsync(
        TransportRequestExecutionSnapshot request,
        IReadOnlyList<JobBatchPlan> batches,
        CancellationToken cancellationToken = default) =>
        throw new NotSupportedException();

    /// <summary>
    /// FL-08 / WH-06: a Job that looks after a robot and carries nothing, so it has no TransportRequest behind it (a request
    /// needs at least one Container). Every step of the workflow must run once per Job. Same key: same Job.
    /// </summary>
    Task<Guid> ProvisionRobotJobAsync(RobotJobRequest request, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException();
}

public sealed record RobotJobRequest(
    Guid WarehouseId,
    Guid MapVersionId,
    Guid WorkflowId,
    string ProvisioningKey,
    IReadOnlyDictionary<string, System.Text.Json.JsonElement> Inputs);

/// <summary>The Jobs that carry containers on from the quality inspection point after their report.</summary>
public static class InspectionRedelivery
{
    /// <summary>Moves a container from one point to another; its inspection step is switched off for these Jobs.</summary>
    public const string WorkflowCode = "INTERNAL_RELOCATION";

    /// <summary>Context value of such a Job.</summary>
    public const string ContextKey = "inspectionRedelivery";

    /// <summary>In the ProvisioningKey of such a Job ("{request}:QI-...").</summary>
    public const string KeyMark = ":QI-";

    /// <summary>Same trip, same key: asking twice never makes two Jobs.</summary>
    public static string BatchKey(Guid tripId, int batchNo) => $"QI-{tripId.ToString("N")[..12]}-{batchNo:00}";
}
