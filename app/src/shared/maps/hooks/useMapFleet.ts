import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { listRobots } from '../../api/fleetApi';
import { realtimeClient, type RobotTelemetryEvent } from '../../realtime/realtimeClient';
import type { ListRobotsResponse, RobotResponse } from '../../types/contracts';
import { createMapRefreshQueue, isMapTelemetryEvent } from '../mapRefreshQueue';
import type { MapUpdateMode } from '../mapTelemetry';

const EMPTY_FLEET: RobotResponse[] = [];
/** The screen around the map needs battery and state once a second; the map itself reads live poses (`useLiveRobots`). */
const TELEMETRY_PATCH_MS = 1_000;

/** Compares ISO telemetry timestamps by epoch time so fractional-second or offset formats never invert order. */
export function isStaleTelemetry(eventAt: string | null | undefined, currentAt: string | null | undefined): boolean {
  if (!eventAt || !currentAt) return false;
  const eventMs = Date.parse(eventAt);
  const currentMs = Date.parse(currentAt);
  return Number.isFinite(eventMs) && Number.isFinite(currentMs) && eventMs < currentMs;
}

/**
 * Merges live SignalR pose/battery/velocity deltas directly into the React Query snapshot cache
 * (zero REST flood on high-frequency telemetry ticks), while reconciling full robot snapshots via
 * REST on connectivity/health transitions, reconnects, and bounded background polling.
 */
export function useMapFleet(sessionKey: string, focused = true) {
  const queryClient = useQueryClient();
  const [appActive, setAppActive] = useState(
    AppState.currentState !== 'background' && AppState.currentState !== 'inactive',
  );
  const [connected, setConnected] = useState(realtimeClient.isConnected);
  const running = Boolean(sessionKey) && appActive && focused;

  const query = useQuery({
    queryKey: ['map-fleet', sessionKey],
    queryFn: ({ signal }) => listRobots({}, signal),
    enabled: running,
    refetchInterval: running ? (connected ? 15_000 : 5_000) : false,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  const { refetch } = query;

  useEffect(() => {
    const lifecycle = AppState.addEventListener('change', state => setAppActive(state === 'active'));
    const unsubscribe = realtimeClient.onConnectionStateChange(setConnected);
    return () => { lifecycle.remove(); unsubscribe(); };
  }, []);

  useEffect(() => {
    if (!running) return;
    const queryKey = ['map-fleet', sessionKey] as const;
    const queue = createMapRefreshQueue(() => refetch({ cancelRefetch: false }), 1_000);
    const pendingDeltas = new Map<string, RobotTelemetryEvent>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushTelemetryDeltas = () => {
      flushTimer = null;
      if (!pendingDeltas.size) return;
      const batch = new Map(pendingDeltas);
      pendingDeltas.clear();

      let sawUnknownRobot = false;
      queryClient.setQueryData<ListRobotsResponse>(queryKey, (current) => {
        if (!current) {
          sawUnknownRobot = true;
          return current;
        }
        let changed = false;
        const nextItems = current.items.map((robot) => {
          const ev = batch.get(robot.id) ?? batch.get(robot.code);
          if (!ev) return robot;
          batch.delete(robot.id);
          batch.delete(robot.code);
          if (isStaleTelemetry(ev.lastTelemetryAt, robot.lastTelemetryAt)) {
            return robot;
          }
          changed = true;
          return {
            ...robot,
            poseX: ev.poseX,
            poseY: ev.poseY,
            poseYaw: ev.poseYaw,
            batteryPercent: ev.batteryPercent ?? robot.batteryPercent,
            linearVelocity: typeof ev.linearVelocity === 'number' ? ev.linearVelocity : robot.linearVelocity,
            angularVelocity: typeof ev.angularVelocity === 'number' ? ev.angularVelocity : robot.angularVelocity,
            navigationStatus: (ev.navigationStatus ?? robot.navigationStatus) as RobotResponse['navigationStatus'],
            localizationStatus: (ev.localizationStatus ?? robot.localizationStatus) as RobotResponse['localizationStatus'],
            lastTelemetryAt: ev.lastTelemetryAt ?? robot.lastTelemetryAt,
          };
        });
        if (batch.size > 0) sawUnknownRobot = true;
        return changed ? { ...current, items: nextItems } : current;
      });
      if (sawUnknownRobot) {
        queue.request();
      }
    };

    const unsubTelemetry = realtimeClient.onTelemetryUpdated((event) => {
      if (!realtimeClient.isConnected || !isMapTelemetryEvent(event)) return;
      pendingDeltas.set(event.robotId, event);
      if (!flushTimer) {
        flushTimer = setTimeout(flushTelemetryDeltas, TELEMETRY_PATCH_MS);
      }
    });
    const unsubConnectivity = realtimeClient.onConnectivityChanged((event) => {
      if (realtimeClient.isConnected && typeof event?.robotId === 'string' && event.robotId && typeof event.isOnline === 'boolean') {
        queue.request();
      }
    });
    const unsubHealth = realtimeClient.onHealthUpdated((event) => {
      if (realtimeClient.isConnected && typeof event?.robotId === 'string' && event.robotId) {
        queue.request();
      }
    });

    // Reconcile snapshot on focus regain / reconnect.
    queue.request();

    return () => {
      if (flushTimer) clearTimeout(flushTimer);
      pendingDeltas.clear();
      unsubTelemetry();
      unsubConnectivity();
      unsubHealth();
      queue.dispose();
    };
  }, [sessionKey, running, connected, refetch, queryClient]);

  const updateMode: MapUpdateMode = !running ? 'paused' : query.isError ? 'unavailable' : connected ? 'live' : 'polling';
  return { ...query, robots: query.data?.items || EMPTY_FLEET, updateMode };
}
