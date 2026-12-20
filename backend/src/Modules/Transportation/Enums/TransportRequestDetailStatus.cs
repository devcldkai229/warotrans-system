namespace WaroTrans.Transportation.Enums;

public enum TransportRequestDetailStatus
{
    PENDING,
    QUEUED,
    IN_PROGRESS,
    COMPLETED,
    FAILED,
    CANCELLED,

    /// <summary>The request was cancelled while this container was on a robot (or in a Job with cargo on board).</summary>
    CANCEL_PENDING_RECOVERY,

    /// <summary>
    /// It failed the quality inspection and stands there: the person at the inspection deals with it, then it is carried on
    /// or taken out of the stock (InspectionCase). The request stays open, also when it is being cancelled.
    /// </summary>
    INSPECTION_HOLD
}
