namespace WaroTrans.WorkflowExecution.Registry;

/// <summary>
/// The fixed V1 voice catalog. The robot plays these exact sentences; workflows only pick a purpose code.
/// Text and code change together with <see cref="CatalogVersion"/> (robots check it before playing).
/// </summary>
public static class NotifyPurposeCatalog
{
    public const string CatalogVersion = "1";
    public const string Locale = "en-US";

    public const string Pickup = "PICKUP";
    public const string Dropoff = "DROPOFF";
    public const string QualityInspection = "QUALITY_INSPECTION";
    public const string JobCompleted = "JOB_COMPLETED";

    public sealed record NotifyPurpose(string Code, string Text);

    public static IReadOnlyList<NotifyPurpose> All { get; } =
    [
        new(Pickup, "I have arrived at the pickup point. Please load the containers onto the robot."),
        new(Dropoff, "I have arrived at the delivery point. Please unload the containers from the robot."),
        new(QualityInspection, "I have arrived at the quality inspection point."),
        new(JobCompleted, "I have completed the job.")
    ];

    public static bool TryGet(string? code, out NotifyPurpose purpose)
    {
        purpose = All.FirstOrDefault(p => string.Equals(p.Code, code, StringComparison.Ordinal))!;
        return purpose is not null;
    }
}
