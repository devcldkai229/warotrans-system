namespace WaroTrans.Identity;

/// <summary>Rate-limit policy names of the sign-in routes (the Host calls UseRateLimiter).</summary>
public static class IdentityRateLimits
{
    public const string Login = "identity-login";
    public const string Refresh = "identity-refresh";
}
