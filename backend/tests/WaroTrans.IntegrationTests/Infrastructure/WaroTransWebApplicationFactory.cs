using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using System.Globalization;

namespace WaroTrans.IntegrationTests.Infrastructure;

public sealed class WaroTransWebApplicationFactory : WebApplicationFactory<Program>
{
    public const string TestTopicPrefix = "warotrans-it/v1";

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseSetting("environment", "Development");
        builder.UseSetting("ConnectionStrings:PostgreSQL", TestConnectionStrings.PostgreSql);
        builder.UseSetting("ConnectionStrings:MongoDB", TestConnectionStrings.MongoDb);
        builder.UseSetting("Mongo:ConnectionString", TestConnectionStrings.MongoDb);
        builder.UseSetting("Mongo:DatabaseName", TestConnectionStrings.MongoDatabaseName);
        builder.UseSetting("Authentication:Jwt:Key", "warotrans-integration-test-signing-key-0123456789");
        // Every test client shares one (unknown) address: per-viewer sign-in limits would throttle the suite.
        builder.UseSetting("Identity:LoginProtection:LoginRequestsPerMinute", "0");
        builder.UseSetting("Identity:LoginProtection:RefreshRequestsPerMinute", "0");
        builder.UseSetting("Mqtt:Host", TestConnectionStrings.MqttHost);
        builder.UseSetting("Mqtt:Port", TestConnectionStrings.MqttPort.ToString(CultureInfo.InvariantCulture));
        // The tests make robots silent on purpose and CI has no broker: robot silence must not wait for a proven link.
        builder.UseSetting("Mqtt:SilenceNeedsLink", "false");
        builder.UseSetting("Mqtt:ClientId", $"warotrans-test-{Guid.NewGuid():N}");
        // Own topic tree: never the live warotrans/v1 that real robots (RBT-001) listen and publish on.
        builder.UseSetting("Mqtt:TopicPrefix", TestTopicPrefix);
        builder.UseSetting("Mqtt:HeartbeatTimeoutSeconds", "2");
        builder.UseSetting("Mqtt:CommandAckTimeoutSeconds", "60");
        // Host Development may use S3; integration import/preview asserts local /map-assets/ static files.
        builder.UseSetting("MapAssetStorage:Provider", "Local");
        // Evidence is a separate process; the existing suites run without it (EvidenceBridge tests opt in).
        builder.UseSetting("EvidenceBridge:Enabled", "false");
        // TRN-03: a robot that cannot be sent to parking yet is not waited for here (no parking places on the test map).
        builder.UseSetting("TransportCancellation:ParkingRetrySeconds", "0");

        builder.ConfigureTestServices(services =>
        {
            services.AddAuthentication(options =>
                {
                    options.DefaultAuthenticateScheme = TestAuthenticationHandler.SchemeName;
                    options.DefaultChallengeScheme = TestAuthenticationHandler.SchemeName;
                })
                .AddScheme<AuthenticationSchemeOptions, TestAuthenticationHandler>(
                    TestAuthenticationHandler.SchemeName,
                    options =>
                    {
                        // A request that brings its own token (header, or ?access_token= for hubs / images) goes
                        // through the production JWT validation.
                        options.ForwardDefaultSelector = context =>
                            context.Request.Headers.ContainsKey("Authorization")
                            || context.Request.Query.ContainsKey("access_token")
                                ? JwtBearerDefaults.AuthenticationScheme
                                : null;
                    });

            // Avoid real outbound MQTT connect stalls during IssueNavigate; inbound ack/result still use broker.
            services.AddSingleton<CapturingMqttRobotCommandPublisher>();
            services.AddSingleton<WaroTrans.BuildingBlocks.Mqtt.IMqttRobotCommandPublisher>(
                sp => sp.GetRequiredService<CapturingMqttRobotCommandPublisher>());
            services.AddSingleton<WaroTrans.BuildingBlocks.Mqtt.IMqttRobotTeleopPublisher>(
                sp => sp.GetRequiredService<CapturingMqttRobotCommandPublisher>());
            services.AddSingleton<WaroTrans.BuildingBlocks.Mqtt.IMqttRobotInteractionPublisher>(
                sp => sp.GetRequiredService<CapturingMqttRobotCommandPublisher>());
            services.AddSingleton<WaroTrans.BuildingBlocks.Mqtt.IMqttTrafficEpochPublisher>(
                sp => sp.GetRequiredService<CapturingMqttRobotCommandPublisher>());
        });
    }
}
