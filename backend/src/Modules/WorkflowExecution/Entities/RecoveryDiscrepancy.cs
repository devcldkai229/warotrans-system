namespace WaroTrans.WorkflowExecution.Entities;

/// <summary>
/// A container of a recovery that staff could not hand on as it should be: missing, or damaged. Staff report it; only an
/// Administrator decides what becomes of it (the container never leaves the transport request by staff's hand).
/// </summary>
public sealed class RecoveryDiscrepancy
{
    public Guid Id { get; set; }
    public Guid CaseId { get; set; }
    public Guid JobId { get; set; }
    public Guid ContainerId { get; set; }

    /// <summary>MISSING or DAMAGED.</summary>
    public string Kind { get; set; } = string.Empty;
    public string? Note { get; set; }
    public Guid ReportedBy { get; set; }
    public DateTimeOffset ReportedAt { get; set; }

    /// <summary>Null until an Administrator decides (<see cref="RecoveryDecisions"/>).</summary>
    public string? Decision { get; set; }
    public Guid? DecidedBy { get; set; }
    public DateTimeOffset? DecidedAt { get; set; }
}

public static class DiscrepancyKinds
{
    public const string Missing = "MISSING";
    public const string Damaged = "DAMAGED";
    public static readonly string[] All = [Missing, Damaged];
}
