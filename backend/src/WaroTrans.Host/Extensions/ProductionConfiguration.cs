using WaroTrans.BuildingBlocks.Configuration;

namespace WaroTrans.Host.Extensions;

/// <summary>The Host's Production fail-fast checks (design §6.1, S2, S6). Setting names only in the error.</summary>
public static class ProductionConfiguration
{
    public static void ValidateProductionConfiguration(this WebApplicationBuilder builder, bool migrateOnly)
    {
        if (!ProductionGuard.Applies(builder.Environment, builder.Configuration))
        {
            return;
        }

        var configuration = builder.Configuration;
        var guard = new ProductionGuard(configuration)
            .RequireCloudConnectionString("ConnectionStrings:PostgreSQL")
            .RequireCloudConnectionString("ConnectionStrings:MongoDB")
            .RequireSecret("Authentication:Jwt:Key");

        if (!migrateOnly)
        {
            // The Fault Injection Lab can stop or disturb robots: on a Production Host only when explicitly allowed too
            // (Lab:AllowInProduction, owner decision 2026-12-09 for the defence demo).
            if (!configuration.GetValue("Lab:AllowInProduction", false))
            {
                guard.RequireFalse("Lab:Enabled");
            }

            guard
                .RequirePublicOrCloudHost("Mqtt:Host")
                .RequireTrue("Mqtt:UseTls")
                .RequireOneOf("Mqtt:Port", "8883", "443")
                .RequireTrue("EvidenceBridge:Enabled")
                .RequirePublicHttpsUrl("EvidenceBridge:RecorderBaseUrl")
                .RequireSecret("EvidenceBridge:ServiceToken")
                .RequireEquals("MapAssetStorage:Provider", "S3")
                .Require("MapAssetStorage:S3:BucketName")
                .RequireTrue("ReverseProxy:TrustCloudFrontProto")
                .RequireTrue("ReverseProxy:TrustCloudFrontViewerAddress")
                .RequireSecret("ReverseProxy:OriginVerifyValue")
                .RequireSecret("Deployment:OperatorToken")
                .RequireEquals("LiveCamera:Provider", "CloudRelay");

            var origins = configuration.GetSection("Cors:AllowedOrigins").Get<string[]>() ?? [];
            guard.Check(
                origins.Length > 0 && origins.All(o =>
                    Uri.TryCreate(o, UriKind.Absolute, out var uri)
                    && uri.Scheme == Uri.UriSchemeHttps
                    && !ProductionGuard.IsLocalHost(uri.Host)),
                "Cors:AllowedOrigins must list public https origins only");
        }

        guard.ThrowIfInvalid("WaroTrans Host");
    }
}
