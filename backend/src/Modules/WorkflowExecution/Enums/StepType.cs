namespace WaroTrans.WorkflowExecution.Enums;

public enum StepType
{
    CHECK,
    MOVE,
    HUMAN_INTERACTION,
    WAIT,

    /// <summary>Advisory voice announcement on the assigned robot. Never blocks cargo flow on audio failure.</summary>
    NOTIFY
}
