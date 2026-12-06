using WaroTrans.BuildingBlocks.Abstractions;

namespace WaroTrans.UnitTests.BuildingBlocks.Authorization;

public class AuditRedactionTests
{
    [Theory]
    [InlineData("password")]
    [InlineData("temporaryPassword")]
    [InlineData("PasswordHash")]
    [InlineData("refreshToken")]
    [InlineData("apiSecret")]
    public void Secrets_never_reach_the_audit_log(string key)
    {
        var redacted = AuditRedaction.Redact(new Dictionary<string, object?> { [key] = "x", ["role"] = "ADMIN" })!;

        Assert.False(redacted.ContainsKey(key));
        Assert.Equal("ADMIN", redacted["role"]);
    }

    [Fact]
    public void Nothing_in_nothing_out() => Assert.Null(AuditRedaction.Redact(null));


    [Fact]
    public void A_key_containing_credential_is_removed_and_the_role_stays()
    {
        var redacted = AuditRedaction.Redact(new Dictionary<string, object?> { ["userCredentials"] = "x", ["role"] = "ADMIN" })!;

        Assert.False(redacted.ContainsKey("userCredentials"));
        Assert.Equal("ADMIN", redacted["role"]);
    }

    [Fact]
    public void Values_without_a_sensitive_key_are_all_kept()
    {
        var redacted = AuditRedaction.Redact(new Dictionary<string, object?> { ["role"] = "STAFF", ["status"] = "ACTIVE" })!;

        Assert.Equal(2, redacted.Count);
        Assert.Equal("STAFF", redacted["role"]);
        Assert.Equal("ACTIVE", redacted["status"]);
    }

    [Fact]
    public void An_empty_dictionary_comes_back_empty()
    {
        var redacted = AuditRedaction.Redact(new Dictionary<string, object?>());

        Assert.NotNull(redacted);
        Assert.Empty(redacted);
    }
}
