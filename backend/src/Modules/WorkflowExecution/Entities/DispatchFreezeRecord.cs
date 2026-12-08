namespace WaroTrans.WorkflowExecution.Entities;

/// <summary>The one row of the maintenance freeze (<see cref="Contracts.IDispatchFreeze"/>); Id is always 1.</summary>
public sealed class DispatchFreezeRecord
{
    public const int SingletonId = 1;

    public int Id { get; set; } = SingletonId;
    public bool Frozen { get; set; }
    public string? Reason { get; set; }
    public string? SetBy { get; set; }
    public DateTimeOffset SetAt { get; set; }
}
