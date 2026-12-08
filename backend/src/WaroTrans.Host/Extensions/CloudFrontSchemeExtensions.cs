using WaroTrans.BuildingBlocks.Http;

namespace WaroTrans.Host.Extensions;

/// <summary>
/// In AWS the browser talks HTTPS to CloudFront and CloudFront talks to the ALB, so the request reaches the Host with
/// the ALB's scheme. The refresh cookie is <c>Secure</c> only on HTTPS requests, so with
/// <c>ReverseProxy:TrustCloudFrontProto=true</c> the scheme is taken from CloudFront's <c>CloudFront-Forwarded-Proto</c>
/// header, but only on a request that carries the secret origin header (<see cref="ReverseProxyOptions"/>): a header
/// sent by anyone else is ignored.
/// </summary>
public static class CloudFrontSchemeExtensions
{
    public const string HeaderName = ViewerAddress.CloudFrontProtoHeader;

    public static IApplicationBuilder UseCloudFrontScheme(this WebApplication app)
    {
        var options = app.Configuration.GetSection(ReverseProxyOptions.SectionName).Get<ReverseProxyOptions>()
                      ?? new ReverseProxyOptions();
        if (!options.TrustCloudFrontProto)
        {
            return app;
        }

        return app.Use((context, next) =>
        {
            if (ViewerAddress.CameThroughCloudFront(context.Request, options))
            {
                var proto = context.Request.Headers[HeaderName].ToString();
                if (proto is "https" or "http")
                {
                    context.Request.Scheme = proto;
                }
            }

            return next(context);
        });
    }
}
