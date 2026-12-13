import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../../features/auth/authContext';
import { ApiError, getAccessToken, getUserErrorMessage } from '../api/client';
import { listNotifications } from '../api/notificationsApi';
import { ROLES, sessionIs } from '../auth/roles';
import { notificationInboxKey, saveNotificationRead, subscribeInboxUpdates } from './notificationInbox';
import { realtimeClient, toLiveNotification } from './realtimeClient';

export function useNotificationInbox(enabled = true) {
  const { session } = useAuth();
  const client = useQueryClient();
  const available = enabled && sessionIs(session, ROLES.everyone);
  const accountId = session?.id || '';
  const role = session?.role || '';
  const queryKey = notificationInboxKey(accountId, role);
  const [active, setActive] = useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const writes = useRef(new Set<AbortController>());
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => listNotifications(signal),
    enabled: available && active,
    staleTime: 0,
    refetchInterval: available && active ? 15_000 : false,
    refetchIntervalInBackground: false,
    retry: (count, error) => count < 1 && !(error instanceof ApiError && [401, 403, 404].includes(error.status)),
  });
  const { refetch } = query;
  const read = useMutation({
    mutationFn: async (id: string | null) => {
      if (!available || !getAccessToken()) throw new Error('Sign in with notification access to save read status.');
      const controller = new AbortController();
      writes.current.add(controller);
      try { await saveNotificationRead(client, notificationInboxKey(accountId, role), id, controller.signal); }
      finally { writes.current.delete(controller); }
    },
    retry: false,
  });

  useEffect(() => {
    const lifecycle = AppState.addEventListener('change', state => setActive(state === 'active'));
    return () => { lifecycle.remove(); };
  }, []);

  useEffect(() => {
    read.reset();
    const pending = writes.current;
    return () => { pending.forEach(controller => controller.abort()); pending.clear(); };
  }, [accountId, role, read.reset]);

  useEffect(() => {
    if (!available || !active) return;
    return subscribeInboxUpdates(
      realtimeClient,
      () => refetch({ cancelRefetch: false }),
      { initialRefresh: false },
    );
  }, [accountId, role, available, active, refetch]);

  const refreshNotifications = useCallback(async () => {
    if (!available || !active) return;
    read.reset();
    await refetch({ cancelRefetch: false });
  }, [available, active, read.reset, refetch]);

  // Permission failures must not leave previously visible records on screen.
  const denied = query.error instanceof ApiError && [401, 403].includes(query.error.status);
  const data = available && !denied ? query.data : undefined;
  const notifications = useMemo(
    () => (data?.items ? data.items.map(toLiveNotification) : []),
    [data?.items],
  );
  const markNotificationRead = useCallback(
    async (id: string) => {
      await read.mutateAsync(id);
    },
    [read.mutateAsync],
  );
  const markAllNotificationsRead = useCallback(async () => {
    await read.mutateAsync(null);
  }, [read.mutateAsync]);

  const unreadCount = data?.unreadCount || 0;
  const notificationsLoading = available && query.isPending;
  const notificationsRefreshing = query.isFetching;
  const notificationsError = query.error
    ? getUserErrorMessage(query.error, 'Could not load notifications. Try again.')
    : null;
  const notificationReadError =
    read.error instanceof ApiError && read.error.status === 401
      ? 'Could not verify this read request. Refresh the inbox before trying again.'
      : read.error
        ? getUserErrorMessage(read.error, 'Could not save read status. Try again.')
        : null;
  const isSavingNotification = read.isPending;

  return useMemo(
    () => ({
      notifications,
      unreadCount,
      notificationsAvailable: available,
      notificationsLoading,
      notificationsRefreshing,
      notificationsError,
      notificationReadError,
      isSavingNotification,
      refreshNotifications,
      markNotificationRead,
      markAllNotificationsRead,
    }),
    [
      notifications,
      unreadCount,
      available,
      notificationsLoading,
      notificationsRefreshing,
      notificationsError,
      notificationReadError,
      isSavingNotification,
      refreshNotifications,
      markNotificationRead,
      markAllNotificationsRead,
    ],
  );
}

export type NotificationInboxState = ReturnType<typeof useNotificationInbox>;
