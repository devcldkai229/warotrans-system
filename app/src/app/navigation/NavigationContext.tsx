import React, { createContext, useContext, useMemo, useState, useRef, useEffect, useCallback, ReactNode } from 'react';
import { BackHandler, Linking, Platform, ToastAndroid } from 'react-native';
import { t } from '../../shared/i18n';
import { registerReturnStack, takeReturnPoint } from '../../shared/utils/returnPoint';

export type MainTab = 'home' | 'jobs' | 'transport';
export type TransitionKind = 'initial' | 'push' | 'pop' | 'replace' | 'tab';
export type AppScreen = MainTab | 'job_detail' | 'job_monitoring' | 'transport_create' | 'create_container'
  | 'stock_vouchers' | 'stock_voucher_create' | 'stock_voucher_detail' | 'container_detail'
  | 'inventory_lookup' | 'live_map' | 'manual_drive' | 'payload_recovery' | 'fleet_recall' | 'replenishment'
  | 'point_to_point' | 'block_path' | 'transport_history' | 'transport_detail' | 'offline_hud' | 'scanner_hud' | 'scanner'
  | 'change_password' | 'inspection_cases' | 'inspection_case';
type Entry = { screen: AppScreen; params: Record<string, any> };
export interface NavigationState { currentScreen: AppScreen; activeTab: MainTab; params: Record<string, any> }
interface NavigationContextType extends NavigationState {
  navigate: (screen: AppScreen, params?: Record<string, any>) => void;
  replace: (screen: AppScreen, params?: Record<string, any>) => void;
  switchTab: (tab: MainTab) => void; goBack: () => void;
  transitionKind: TransitionKind; transitionSeq: number;
  activeJobCount: number; setActiveJobCount: (count: number) => void;
  dockHeight: number; setDockHeight: (height: number) => void;
}
const NavigationContext = createContext<NavigationContextType | undefined>(undefined);
const screens = new Set<AppScreen>(['home','jobs','transport','job_detail','job_monitoring','transport_create',
  'create_container','stock_vouchers','stock_voucher_create','stock_voucher_detail','container_detail','inventory_lookup','live_map','manual_drive','payload_recovery','fleet_recall','replenishment','point_to_point',
  'block_path','transport_history','transport_detail','offline_hud','scanner_hud','scanner','change_password','inspection_cases','inspection_case']);
export function isMainTabScreen(screen: string): screen is MainTab { return ['home','jobs','transport'].includes(screen); }
export function tabFor(screen: AppScreen): MainTab {
  if (isMainTabScreen(screen)) return screen;
  if (['job_detail', 'job_monitoring', 'live_map', 'payload_recovery'].includes(screen)) return 'jobs';
  if (screen === 'change_password' || screen === 'block_path' || screen === 'fleet_recall') return 'home';
  return 'transport';
}
function normalizeEntry(screen: AppScreen, params: Record<string, any> = {}): Entry {
  if (screen === 'replenishment') return { screen: 'transport_create', params: { ...params, workflow: 'REPLENISHMENT' } };
  if (screen === 'point_to_point') return { screen: 'transport_create', params: { ...params, workflow: 'POINT_TO_POINT_TRANSPORT' } };
  return { screen, params };
}
export function isSameRoute(a: Entry, b: Entry): boolean {
  if (a.screen !== b.screen) return false;
  switch (a.screen) {
    case 'job_detail':
    case 'job_monitoring':
    case 'payload_recovery':
    case 'live_map':
      return (a.params?.jobId ?? '') === (b.params?.jobId ?? '');
    case 'transport_detail':
      return (a.params?.requestId ?? '') === (b.params?.requestId ?? '');
    case 'stock_voucher_detail':
      return (a.params?.voucherId ?? '') === (b.params?.voucherId ?? '');
    case 'inspection_case':
      return (a.params?.caseId ?? '') === (b.params?.caseId ?? '');
    case 'container_detail':
      return (a.params?.containerId ?? a.params?.barcode ?? '') === (b.params?.containerId ?? b.params?.barcode ?? '');
    case 'manual_drive':
      return (a.params?.robotId ?? '') === (b.params?.robotId ?? '');
    default:
      return true;
  }
}
function findLastRouteIndex(entries: Entry[], target: Entry): number {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (isSameRoute(entries[i], target)) return i;
  }
  return -1;
}
export function pushNavigationEntry(
  currentStack: Entry[],
  screen: AppScreen,
  params: Record<string, any> = {},
): { stack: Entry[]; historyMode: 'push' | 'replace' } {
  const next = normalizeEntry(screen, params);
  if (isMainTabScreen(next.screen)) {
    return { stack: [next], historyMode: 'replace' };
  }
  const idx = findLastRouteIndex(currentStack, next);
  if (idx >= 0) {
    return { stack: [...currentStack.slice(0, idx), next], historyMode: 'replace' };
  }
  return { stack: [...currentStack, next], historyMode: 'push' };
}
export function replaceNavigationEntry(
  currentStack: Entry[],
  screen: AppScreen,
  params: Record<string, any> = {},
): Entry[] {
  const next = normalizeEntry(screen, params);
  if (isMainTabScreen(next.screen)) {
    return [next];
  }
  const base = currentStack.slice(0, -1);
  const idx = findLastRouteIndex(base, next);
  if (idx >= 0) {
    return [...base.slice(0, idx), next];
  }
  return [...base, next];
}
export function popNavigationEntry(currentStack: Entry[]): Entry[] {
  if (currentStack.length > 1) {
    return currentStack.slice(0, -1);
  }
  const top = currentStack[0]?.screen ?? 'home';
  const fallbackTab: MainTab = isMainTabScreen(top) ? 'home' : tabFor(top);
  return [{ screen: fallbackTab, params: {} }];
}
export function parseNavigationUrl(url: string): Entry {
  const query = new URL(url).searchParams;
  const raw = query.get('screen') || 'home';
  const aliases: Record<string, AppScreen> = {
    'home-map':'home','home-pulse':'home','jobs-my':'jobs','jobs-global':'jobs','jobs-history':'jobs','jobs-empty':'jobs',
    'transport-hub':'transport','job-detail':'job_detail','handover-hud':'job_detail','mismatch-modal':'job_detail',
    'job-monitoring':'job_monitoring','transport-new':'transport_create','dispatch':'transport_create',
    'create-container':'create_container','inventory-lookup':'inventory_lookup','live-map':'live_map','manual-drive':'manual_drive','rescue':'payload_recovery',
    'stock-vouchers':'stock_vouchers','stock-voucher-new':'stock_voucher_create','stock-voucher':'stock_voucher_detail','container-detail':'container_detail',
    'payload-recovery':'payload_recovery','maintenance':'fleet_recall','fleet-recall':'fleet_recall','point-to-point':'point_to_point',
    'block-path':'block_path','transport-history':'transport_history','transport-detail':'transport_detail','offline-hud':'offline_hud','scanner-hud':'scanner_hud','change-password':'change_password',
  };
  const screen = aliases[raw] || (screens.has(raw as AppScreen) ? raw as AppScreen : 'home');
  const params: Record<string, any> = {};
  for (const key of ['modal','view','workflow','container','containerId','barcode','robotId','requestId','issueId','caseId','warehouseId','voucherId','voucherType','target','route','source','destination','qty']) {
    const value = query.get(key); if (value !== null) params[key] = value;
  }
  if (query.get('job') || query.get('jobId')) params.jobId = query.get('job') || query.get('jobId');
  if (raw === 'jobs-global') params.view = 'global';
  if (raw === 'jobs-my') params.view = 'mine';
  if (raw === 'jobs-history') params.view = 'history';
  if (raw === 'handover-hud') params.modal = 'verify';
  if (raw === 'mismatch-modal') params.modal = 'mismatch';
  return normalizeEntry(screen, params);
}
/** Two presses of Back on Home leave the app; one press only says so, so a spare press never closes it. */
export const EXIT_PRESS_MS = 2_000;
export function createExitGuard(now: () => number = Date.now) {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const leaves = now() - last <= EXIT_PRESS_MS;
    last = leaves ? Number.NEGATIVE_INFINITY : now();
    return leaves;
  };
}
function initialEntry(): Entry {
  if (Platform.OS === 'web' && typeof window !== 'undefined') return parseNavigationUrl(window.location.href);
  return { screen: 'home', params: {} };
}
export function NavigationProvider({
  children,
  hardwareBackEnabled = true,
}: {
  children: ReactNode;
  hardwareBackEnabled?: boolean;
}) {
  const [stack, setStack] = useState<Entry[]>(() => [initialEntry()]);
  const stackRef = useRef(stack);
  const [transition, setTransition] = useState<{ kind: TransitionKind; seq: number }>({
    kind: 'initial',
    seq: 0,
  });
  const [activeJobCount, setActiveJobCount] = useState(0);
  const [dockHeight, setDockHeight] = useState(64);
  const current = stack[stack.length - 1];
  const applyStack = useCallback(
    (entries: Entry[], write: 'push' | 'replace' | false = false, kind: TransitionKind = 'replace') => {
      stackRef.current = entries;
      setStack(entries);
      if (kind !== 'initial') {
        setTransition((prev) => ({ kind, seq: prev.seq + 1 }));
      }
      if (write && Platform.OS === 'web' && typeof window !== 'undefined') {
        const entry = entries[entries.length - 1];
        const url = new URL(window.location.href);
        url.search = '';
        url.searchParams.set('screen', entry.screen);
        Object.entries(entry.params).forEach(([key, value]) => {
          if (typeof value === 'string' || typeof value === 'number') url.searchParams.set(key === 'jobId' ? 'job' : key, String(value));
        });
        window.history[write === 'push' ? 'pushState' : 'replaceState']({ waroTransStack: entries }, '', url);
      }
    },
    [],
  );
  const navigate = useCallback((screen: AppScreen, params: Record<string, any> = {}) => {
    const { stack: nextStack, historyMode } = pushNavigationEntry(stackRef.current, screen, params);
    const nextTop = nextStack[nextStack.length - 1];
    const kind: TransitionKind = isMainTabScreen(nextTop.screen)
      ? 'tab'
      : historyMode === 'push'
        ? 'push'
        : 'replace';
    applyStack(nextStack, historyMode, kind);
  }, [applyStack]);
  const replace = useCallback((screen: AppScreen, params: Record<string, any> = {}) => {
    const nextStack = replaceNavigationEntry(stackRef.current, screen, params);
    const nextTop = nextStack[nextStack.length - 1];
    applyStack(nextStack, 'replace', isMainTabScreen(nextTop.screen) ? 'tab' : 'replace');
  }, [applyStack]);
  const switchTab = useCallback((tab: MainTab) => {
    applyStack([{ screen: tab, params: {} }], 'replace', 'tab');
  }, [applyStack]);
  const goBack = useCallback(() => {
    applyStack(popNavigationEntry(stackRef.current), 'replace', 'pop');
  }, [applyStack]);
  useEffect(() => {
    registerReturnStack(() => stackRef.current);
    return () => registerReturnStack(() => []);
  }, []);
  useEffect(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      applyStack(stackRef.current, 'replace', 'initial');
      const onPop = (event: PopStateEvent) =>
        applyStack(event.state?.waroTransStack || [parseNavigationUrl(window.location.href)], false, 'pop');
      window.addEventListener('popstate', onPop);
      return () => window.removeEventListener('popstate', onPop);
    }
    const mayLeave = createExitGuard();
    const hardware = hardwareBackEnabled
      ? BackHandler.addEventListener('hardwareBackPress', () => {
          if (stackRef.current.length === 1 && stackRef.current[0].screen === 'home') {
            if (mayLeave()) return false;
            if (Platform.OS === 'android') ToastAndroid.show(t('Press Back again to leave the app'), ToastAndroid.SHORT);
            return true;
          }
          goBack(); return true;
        })
      : null;
    let mounted = true;
    if (hardwareBackEnabled) {
      // Android closed the app behind the camera or the gallery: open the screen the person was on.
      void takeReturnPoint().then(entries => {
        const known = (entries ?? []).filter(entry => screens.has(entry.screen as AppScreen)) as Entry[];
        const untouched = stackRef.current.length === 1 && stackRef.current[0].screen === 'home';
        if (!mounted || !known.length || !untouched) return;
        applyStack(known, false, 'replace');
        if (Platform.OS === 'android') ToastAndroid.show(t('The phone closed the app to free memory. Take the photo again.'), ToastAndroid.LONG);
      });
    }
    const open = (url: string) => { try { applyStack([parseNavigationUrl(url)], false, 'replace'); } catch {} };
    void Linking.getInitialURL().then(url => { if (url && mounted) open(url); });
    const links = Linking.addEventListener('url', ({ url }) => open(url));
    return () => { mounted = false; hardware?.remove(); links.remove(); };
  }, [applyStack, goBack, hardwareBackEnabled]);
  const value = useMemo<NavigationContextType>(() => ({
    currentScreen: current.screen, activeTab: tabFor(current.screen), params: current.params,
    navigate, replace, switchTab, goBack,
    transitionKind: transition.kind, transitionSeq: transition.seq,
    activeJobCount, setActiveJobCount, dockHeight, setDockHeight,
  }), [current, navigate, replace, switchTab, goBack, transition, activeJobCount, dockHeight]);
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}
/**
 * A tab that is not shown learns once that it was left, then keeps that state: opening and closing screens above it does
 * not render the three tabs (map, Job list, requests) in the middle of the transition.
 */
export function HiddenTabNavigation({ visible, children }: { visible: boolean; children: ReactNode }) {
  const live = useNavigation();
  const kept = useRef(live);
  const wasVisible = useRef(visible);
  if (visible || wasVisible.current) kept.current = live;
  wasVisible.current = visible;
  return <NavigationContext.Provider value={kept.current}>{children}</NavigationContext.Provider>;
}
export function useNavigation() {
  const context = useContext(NavigationContext);
  if (!context) throw new Error('useNavigation must be used within a NavigationProvider');
  return context;
}
