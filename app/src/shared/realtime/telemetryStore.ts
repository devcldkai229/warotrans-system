import { useEffect, useState } from 'react';
import type { RobotTelemetryEvent } from './realtimeClient';

type TelemetryByCode = Record<string, RobotTelemetryEvent>;

/**
 * Last live telemetry per robot code, outside React: it arrives several times a second, so only the component that
 * shows a robot renders, never every screen under the realtime provider.
 */
export function createTelemetryStore() {
  let current: TelemetryByCode = {};
  const listeners = new Set<() => void>();
  const set = (next: TelemetryByCode) => {
    current = next;
    listeners.forEach((listener) => listener());
  };
  return {
    get: () => current,
    patch: (batch: TelemetryByCode) => {
      if (Object.keys(batch).length) set({ ...current, ...batch });
    },
    clear: () => {
      if (Object.keys(current).length) set({});
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const telemetryStore = createTelemetryStore();

/** Calls `push` for the first change at once, then at most once per `minIntervalMs`; the last change is never lost. */
export function throttleLatest(push: () => void, minIntervalMs: number, now: () => number = Date.now) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = Number.NEGATIVE_INFINITY;
  const run = () => {
    timer = null;
    last = now();
    push();
  };
  return {
    request: () => {
      if (timer !== null) return;
      const wait = last + minIntervalMs - now();
      if (wait <= 0) run();
      else timer = setTimeout(run, wait);
    },
    cancel: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

function useTelemetry<T>(select: () => T, key: string, enabled: boolean, minIntervalMs: number): T {
  const [value, setValue] = useState<T>(select);
  useEffect(() => {
    if (!enabled) return;
    // The function form keeps React from calling a selected value; an unchanged reference renders nothing.
    const throttle = throttleLatest(() => setValue(() => select()), minIntervalMs);
    throttle.request();
    const unsubscribe = telemetryStore.subscribe(throttle.request);
    return () => { unsubscribe(); throttle.cancel(); };
    // `select` is rebuilt every render; `key` says when it reads something else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, minIntervalMs]);
  return value;
}

/** Live telemetry of one robot; renders only when this robot reports, at most once per `minIntervalMs`. */
export function useRobotLive(robotCode: string | null | undefined, minIntervalMs = 1_000): RobotTelemetryEvent | undefined {
  const value = useTelemetry(
    () => (robotCode ? telemetryStore.get()[robotCode] : undefined), robotCode ?? '', true, minIntervalMs);
  // Right after the robot changes, the value still belongs to the previous one.
  return value && value.robotCode === robotCode ? value : undefined;
}

/** Live telemetry of every robot, at most once per `minIntervalMs`. */
export function useFleetLive(minIntervalMs = 1_000, enabled = true): TelemetryByCode {
  return useTelemetry(telemetryStore.get, 'fleet', enabled, minIntervalMs);
}
