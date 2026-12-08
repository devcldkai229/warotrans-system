namespace WaroTrans.Identity.Security;

/// <summary>Brute-force protection of sign-in (section <c>Identity:LoginProtection</c>; design S1).</summary>
public sealed class LoginProtectionOptions
{
    public const string SectionName = "Identity:LoginProtection";

    /// <summary>Per-viewer request limits on /api/identity/login and /refresh (0 = no limit, tests only).</summary>
    public int LoginRequestsPerMinute { get; set; } = 10;

    public int RefreshRequestsPerMinute { get; set; } = 60;

    /// <summary>Failed sign-ins of one username within <see cref="FailureWindowMinutes"/> that lock it.</summary>
    public int MaxFailures { get; set; } = 10;

    public int FailureWindowMinutes { get; set; } = 15;

    public int LockoutMinutes { get; set; } = 15;
}
