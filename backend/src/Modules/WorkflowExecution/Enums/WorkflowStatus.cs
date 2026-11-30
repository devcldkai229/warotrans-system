namespace WaroTrans.WorkflowExecution.Enums;

public enum WorkflowStatus
{
    DRAFT,
    PUBLISHED,

    /// <summary>
    /// A version a newer one replaced when it was published. Only one version of a code is PUBLISHED. No new request
    /// takes an ARCHIVED version; a request made on it before keeps running on it, and a new version can be drafted
    /// from it to bring it back.
    /// </summary>
    ARCHIVED
}
