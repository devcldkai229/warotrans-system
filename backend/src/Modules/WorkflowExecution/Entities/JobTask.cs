using System.Text.Json;
using WaroTrans.WorkflowExecution.Enums;

namespace WaroTrans.WorkflowExecution.Entities;

public sealed class JobTask
{
    public Guid Id { get; set; }
    public Guid JobId { get; set; }
    public Guid WorkflowTaskId { get; set; }
    public int SequenceNo { get; set; }
    public Dictionary<string, JsonElement> ContextValues { get; set; } = new();
    public JobTaskStatus Status { get; set; }
    public DateTimeOffset? StartedAt { get; set; }
    public DateTimeOffset? CompletedAt { get; set; }
    public string? FailureCode { get; set; }
    public Guid? HandoverClaimedBy { get; set; }
    public Guid? HandoverClaimMoveId { get; set; }
    public DateTimeOffset? HandoverClaimedAt { get; set; }
    public DateTimeOffset? HandoverHeartbeatAt { get; set; }
    public DateTimeOffset? HandoverBeganAt { get; set; }
    public DateTimeOffset? HandoverWorkDeadline { get; set; }
    public DateTimeOffset? HandoverConfirmedAt { get; set; }
    public int HandoverVersion { get; set; }
    /// <summary>When the holder's phone sent a verified scan of every container of this stop; arms the robot button.</summary>
    public DateTimeOffset? HandoverScannedAt { get; set; }
    /// <summary>The verified barcode per container (containerId → barcode) from <see cref="HandoverScannedAt"/>.</summary>
    public Dictionary<Guid, string>? HandoverScannedBarcodes { get; set; }

    public Job Job { get; set; } = null!;
    public ICollection<JobStep> JobSteps { get; set; } = [];
}
