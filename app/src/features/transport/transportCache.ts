import type { QueryClient } from '@tanstack/react-query';

/**
 * Invalidates all cross-screen React Query caches affected when a transport
 * request is created, queued, started, cancelled, or rejected.
 */
export function invalidateTransportState(queryClient: QueryClient, requestId?: string | null) {
  if (requestId) {
    void queryClient.invalidateQueries({ queryKey: ['transport-request', requestId] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-jobs', requestId] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-cancellation', requestId] });
  }
  void queryClient.invalidateQueries({ queryKey: ['recent-dispatches'] });
  void queryClient.invalidateQueries({ queryKey: ['transport-history'] });
  void queryClient.invalidateQueries({ queryKey: ['jobs'] });
  void queryClient.invalidateQueries({ queryKey: ['handover-stops-mine'] });
  void queryClient.invalidateQueries({ queryKey: ['inventory-containers'] });
  void queryClient.invalidateQueries({ queryKey: ['container-detail'] });
  void queryClient.invalidateQueries({ queryKey: ['container-detail-context'] });
  void queryClient.invalidateQueries({ queryKey: ['stock-voucher'] });
  void queryClient.invalidateQueries({ queryKey: ['stock-vouchers'] });
}
