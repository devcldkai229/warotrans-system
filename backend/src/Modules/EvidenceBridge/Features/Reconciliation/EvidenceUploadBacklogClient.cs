using System.Net.Http.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using WaroTrans.EvidenceBridge.Contracts;
using WaroTrans.EvidenceBridge.Features.Relay;
using WaroTrans.EvidenceBridge.Services;

namespace WaroTrans.EvidenceBridge.Features.Reconciliation;

internal sealed class EvidenceUploadBacklogClient(
    IHttpClientFactory http,
    IOptions<EvidenceBridgeOptions> options,
    ILogger<EvidenceUploadBacklogClient> logger) : IEvidenceUploadBacklog
{
    private const string Path = "api/evidence/integrations/upload-backlog";

    public async Task<EvidenceUploadBacklog> GetAsync(CancellationToken cancellationToken = default)
    {
        if (!options.Value.Enabled)
        {
            return new EvidenceUploadBacklog(0, 0, 0, [], "evidence_disabled");
        }

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, Path);
            request.Headers.Add(ServiceTokenEndpointFilter.HeaderName, options.Value.ServiceToken);
            using var response = await http.CreateClient(EvidenceOutboxRelay.HttpClientName).SendAsync(request, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                return new EvidenceUploadBacklog(0, 0, 0, [], $"recorder_http_{(int)response.StatusCode}");
            }

            return await response.Content.ReadFromJsonAsync<EvidenceUploadBacklog>(cancellationToken)
                   ?? new EvidenceUploadBacklog(0, 0, 0, [], "recorder_empty_answer");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !cancellationToken.IsCancellationRequested)
        {
            logger.LogWarning("Evidence upload backlog unavailable: {Error}", ex.GetType().Name);
            return new EvidenceUploadBacklog(0, 0, 0, [], "recorder_unreachable");
        }
    }
}
