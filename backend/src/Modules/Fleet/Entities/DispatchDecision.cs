using System.Text.Json;
using WaroTrans.Fleet.Enums;

namespace WaroTrans.Fleet.Entities;

public sealed class DispatchDecision
{
    public Guid Id { get; set; }
    public Guid JobId { get; set; }
    public Guid? RobotId { get; set; }
    public DispatchDecisionType Type { get; set; }
    public JsonDocument CandidateEvaluations { get; set; } = null!;

    /// <summary>FLT-01: START / RESUME (what asked for a robot).</summary>
    public string? Trigger { get; set; }

    /// <summary>The operator who chose or overrode; null when the system chose.</summary>
    public Guid? ActorId { get; set; }

    /// <summary>Set when an operator dispatched a robot that was not eligible (battery unknown / stale only).</summary>
    public string? OverrideReason { get; set; }

    /// <summary>BOTH-03: why the robot was refused, for Type REFUSED.</summary>
    public string? RefusalCode { get; set; }

    /// <summary>SYSTEM (the system chose) or OPERATOR (a person named the robot); null on decisions stored before.</summary>
    public string? SelectionSource { get; set; }

    /// <summary>Why this robot: a DispatchExplanation (code and values) for the web to word.</summary>
    public JsonDocument? Explanation { get; set; }

    /// <summary>The pairings weighed when several Jobs were matched with several robots at once.</summary>
    public JsonDocument? Alternatives { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
}
