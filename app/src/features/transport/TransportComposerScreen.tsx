import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowRight,
  Box,
  Check,
  CheckCircle2,
  CircleAlert,
  Clock,
  Map as MapIcon,
  MapPin,
  ScanLine,
  Search,
  X,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import {
  Button,
  CurvedArrowRight,
  CurvedChevronDown,
  CurvedChevronRight,
  CurvedChevronUp,
  EmptyState,
  ReceiptSeam,
  ScreenHeader,
  SegmentedControl,
  StatusPill,
  Text,
  TextField,
} from '../../shared/ui';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { typography } from '../../shared/theme/typography';
import {
  getContainerWithListContext,
  getMapVersionDetail,
  getOperatingContext,
  getWorkflowRequestInputSchema,
  listContainers,
  listPublishedWorkflows,
  listStorageLocations,
  listTransportRequests,
  queueTransportRequest,
  type ContainerListItem,
  type CreateTransportRequestResponse,
  type QueueTransportRequestResponse,
} from '../../shared/api';
import { getUserErrorMessage } from '../../shared/api/client';
import { MapViewport } from '../../shared/maps/MapViewport';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { t } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import {
  EASE_OUT,
  SkeletonPulse,
  SPRING_POP,
  useReducedMotionPreference,
} from '../../shared/motion';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  formatDispatchTimestamp,
  formatPlaceLabel,
  formatWorkflowDisplayName,
  parseStaffInputs,
} from './dispatchData';
import { submitDispatch } from './dispatchSubmission';
import { startQueuedJobs, type JobStartResult } from './startQueuedJobs';
import { invalidateTransportState } from './transportCache';
import { activeContainerIds } from './transportDraft';
import {
  allowedPlaces,
  availablePlacesForPick,
  buildDetails,
  composerPlaces,
  countEligibleByWorkflow,
  defaultDestination,
  defaultSource,
  excludedEndpointsForPick,
  groupContainers,
  groupContainersByProduct,
  ineligibleReason,
  movementProblem,
  outboundGates,
  outboundMovementProblem,
  placeForEndpoint,
  searchPlaces,
  suggestedPlaces,
  workflowKindOf,
  type ComposerPlace,
  type Movement,
  type WorkflowKind,
} from './composerData';
import {
  WORKFLOW_KIND_TITLE,
  WorkflowPickerSheet,
  workflowKindIcon,
  workflowKindTone,
} from './WorkflowPickerSheet';

type Step = 'containers' | 'places' | 'review';
type GroupMode = 'default' | 'product';
type PickTarget = { end: 'source' | 'destination'; containerIds: string[] | null } | null;
type NoticeBanner = { text: string; tone: 'success' | 'warning' } | null;

interface ReceiptSummary {
  workflowLabel: string;
  cargoLabel: string;
  routeLabel: string;
}

const KIND_HINT: Record<WorkflowKind, string> = {
  INBOUND: 'Containers on a confirmed receiving voucher that are not on a shelf yet.',
  OUTBOUND: 'Containers of a confirmed shipping voucher, still on their shelves.',
  INTERNAL: 'Containers that are on a shelf now.',
  OTHER: 'Containers ready for transport.',
};

function AnimatedProgressSegment({
  active,
  reducedMotion,
  trackStyle,
  fillStyle,
}: {
  active: boolean;
  reducedMotion: boolean;
  trackStyle: object;
  fillStyle: object;
}) {
  const scaleX = useSharedValue(active ? 1 : 0);

  useEffect(() => {
    cancelAnimation(scaleX);
    if (reducedMotion) {
      scaleX.value = active ? 1 : 0;
    } else {
      scaleX.value = withTiming(active ? 1 : 0, { duration: 240, easing: EASE_OUT });
    }
  }, [active, reducedMotion, scaleX]);

  const animatedStyle = useAnimatedStyle(
    () => ({ transform: [{ scaleX: scaleX.value }] }),
    Platform.OS === 'web' ? [scaleX] : undefined,
  );

  return (
    <View style={trackStyle}>
      <Animated.View style={[fillStyle, { transformOrigin: '0% 50%' }, animatedStyle]} />
    </View>
  );
}

function AnimatedStepBody({
  direction,
  animateEnter,
  reducedMotion,
  style,
  children,
}: {
  direction: 1 | -1;
  animateEnter: boolean;
  reducedMotion: boolean;
  style: object;
  children: React.ReactNode;
}) {
  const opacity = useSharedValue(animateEnter ? 0 : 1);
  const translateX = useSharedValue(animateEnter && !reducedMotion ? direction * 18 : 0);

  useEffect(() => {
    if (!animateEnter) return;
    opacity.value = withTiming(1, {
      duration: reducedMotion ? 100 : 180,
      easing: EASE_OUT,
    });
    if (!reducedMotion) {
      translateX.value = withTiming(0, { duration: 180, easing: EASE_OUT });
    }
  }, [animateEnter, reducedMotion, opacity, translateX]);

  const animStyle = useAnimatedStyle(
    () => ({
      opacity: opacity.value,
      transform: [{ translateX: translateX.value }],
    }),
    Platform.OS === 'web' ? [opacity, translateX] : undefined,
  );

  return <Animated.View style={[style, animStyle]}>{children}</Animated.View>;
}

function AnimatedCheckBox({
  checked,
  baseStyle,
  activeStyle,
  iconColor,
  strokeWidth = 3,
  reducedMotion,
}: {
  checked: boolean;
  baseStyle: object;
  activeStyle: object;
  iconColor: string;
  strokeWidth?: number;
  reducedMotion: boolean;
}) {
  const prevRef = useRef(checked);
  const scale = useSharedValue(1);

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = checked;
    if (!reducedMotion && !prev && checked) {
      cancelAnimation(scale);
      scale.value = withSequence(
        withTiming(1.14, { duration: 90, easing: EASE_OUT }),
        withSpring(1, SPRING_POP),
      );
    }
  }, [checked, reducedMotion, scale]);

  const animStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: scale.value }] }),
    Platform.OS === 'web' ? [scale] : undefined,
  );

  return (
    <Animated.View style={[baseStyle, checked && activeStyle, animStyle]}>
      {checked ? <Check size={14} color={iconColor} strokeWidth={strokeWidth} /> : null}
    </Animated.View>
  );
}

function RotatingAccordionChevron({
  expanded,
  color,
  reducedMotion,
}: {
  expanded: boolean;
  color: string;
  reducedMotion: boolean;
}) {
  const rot = useSharedValue(expanded ? 180 : 0);

  useEffect(() => {
    rot.value = reducedMotion
      ? expanded ? 180 : 0
      : withTiming(expanded ? 180 : 0, { duration: 180, easing: EASE_OUT });
  }, [expanded, reducedMotion, rot]);

  const animStyle = useAnimatedStyle(
    () => ({ transform: [{ rotate: `${rot.value}deg` }] }),
    Platform.OS === 'web' ? [rot] : undefined,
  );

  return (
    <Animated.View style={animStyle}>
      <CurvedChevronDown size={15} color={color} />
    </Animated.View>
  );
}

function StaggeredReceiptBlock({
  delayMs,
  reducedMotion,
  style,
  children,
}: {
  delayMs: number;
  reducedMotion: boolean;
  style?: object;
  children: React.ReactNode;
}) {
  const opacity = useSharedValue(0);
  const translateY = useSharedValue(reducedMotion ? 0 : 10);

  useEffect(() => {
    if (reducedMotion) {
      opacity.value = withTiming(1, { duration: 120, easing: EASE_OUT });
      return;
    }
    opacity.value = withDelay(delayMs, withTiming(1, { duration: 220, easing: EASE_OUT }));
    translateY.value = withDelay(delayMs, withTiming(0, { duration: 220, easing: EASE_OUT }));
  }, [delayMs, reducedMotion, opacity, translateY]);

  const animStyle = useAnimatedStyle(
    () => ({
      opacity: opacity.value,
      transform: [{ translateY: translateY.value }],
    }),
    Platform.OS === 'web' ? [opacity, translateY] : undefined,
  );

  return <Animated.View style={[style, animStyle]}>{children}</Animated.View>;
}

async function loadComposer(barcodes: string[], preferredWarehouseId?: string) {
  const [workflows, operating] = await Promise.all([
    listPublishedWorkflows(),
    getOperatingContext(preferredWarehouseId || undefined),
  ]);
  const [containers, locations, map, requests] = await Promise.all([
    listContainers({ warehouseId: operating.warehouse.id, eligibleOnly: false, take: 500 }),
    listStorageLocations({ warehouseId: operating.warehouse.id, activeOnly: true }),
    getMapVersionDetail(operating.map.id),
    listTransportRequests({ take: 200 }),
  ]);
  const missing = barcodes.filter((code) => !containers.items.some((item) => item.barcode === code));
  const extra = (
    await Promise.allSettled(
      missing.map((code) => getContainerWithListContext(code, operating.warehouse.id)),
    )
  ).flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  return {
    ...operating,
    map,
    workflows: workflows.items.filter((item) => item.staffVisible !== false),
    containers: [...containers.items, ...extra],
    locations: locations.items,
    held: activeContainerIds(requests.items),
  };
}

export function TransportComposerScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const { navigate, replace, goBack, params } = useNavigation();
  const { session } = useAuth();
  const { language } = useLanguage();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const routeWarehouseId = typeof params?.warehouseId === 'string' ? params.warehouseId : '';
  // "Move" on a shelved container or "Dispatch" on a voucher: containers arrive preselected.
  const routeBarcodes = useMemo(
    () =>
      (Array.isArray(params?.containers)
        ? params.containers
        : typeof params?.container === 'string'
          ? [params.container]
          : []
      ).filter((code: unknown): code is string => typeof code === 'string' && !!code.trim()),
    [params?.containers, params?.container],
  );
  const routeKey = routeBarcodes.join('|');
  const canStartJobs = sessionIs(session, ROLES.adminOrStaff);
  const context = useQuery({
    queryKey: ['composer-context', session?.id, routeWarehouseId, routeKey],
    queryFn: () => loadComposer(routeBarcodes, routeWarehouseId),
    enabled: canStartJobs,
    retry: false,
    staleTime: 0,
  });
  const prefilled = useRef('');
  const data = context.data;
  const [workflowId, setWorkflowId] = useState('');
  const [workflowSheet, setWorkflowSheet] = useState(false);
  const [step, setStep] = useState<Step>('containers');
  const [preselectedEntry, setPreselectedEntry] = useState(false);
  const prevStepIndexRef = useRef<number>(0);
  const stepDirRef = useRef<1 | -1>(1);
  const hasTransitionedStepRef = useRef(false);
  const changeStep = useCallback((nextStep: Step) => {
    const idxOf = (s: Step) => (s === 'containers' ? 0 : s === 'places' ? 1 : 2);
    const nextIdx = idxOf(nextStep);
    stepDirRef.current = nextIdx >= prevStepIndexRef.current ? 1 : -1;
    prevStepIndexRef.current = nextIdx;
    hasTransitionedStepRef.current = true;
    if (nextStep === 'containers') {
      setPreselectedEntry(false);
    }
    setStep(nextStep);
  }, []);
  const [groupMode, setGroupMode] = useState<GroupMode>('default');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [movements, setMovements] = useState<Record<string, Movement>>({});
  const [query, setQuery] = useState('');
  const [scanner, setScanner] = useState(false);
  const [pick, setPick] = useState<PickTarget>(null);
  const [placeSelectMode, setPlaceSelectMode] = useState(false);
  const [placeSelectedIds, setPlaceSelectedIds] = useState<string[]>([]);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<NoticeBanner>(null);
  const [receipt, setReceipt] = useState<{
    created: CreateTransportRequestResponse;
    queued: QueueTransportRequestResponse | null;
    queueError: string | null;
    started: JobStartResult[];
    summary: ReceiptSummary;
  } | null>(null);
  const [extra, setExtra] = useState<ContainerListItem[]>([]);
  const [outboundGate, setOutboundGate] = useState<ComposerPlace | null>(null);
  const [gatePickerOpen, setGatePickerOpen] = useState(false);
  const lock = useRef(false);

  const workflow = data?.workflows.find((item) => item.id === workflowId);
  const kind = workflowKindOf(workflow?.code);
  const schema = useQuery({
    queryKey: ['workflow-input-schema', workflowId, data?.map.id],
    queryFn: () => getWorkflowRequestInputSchema(workflowId, data?.map.id),
    enabled: canStartJobs && !!workflowId,
  });
  const staffFields = schema.data?.workflowInputs ?? [];
  const places = useMemo(
    () =>
      data
        ? composerPlaces({ endpoints: data.map.endpoints, locations: data.locations, mapId: data.map.id })
        : [],
    [data],
  );
  const fixedPickupPlace = useMemo(
    () => (schema.data?.fixedPickupEndpointId ? placeForEndpoint(places, schema.data.fixedPickupEndpointId) : null),
    [places, schema.data?.fixedPickupEndpointId],
  );
  const fixedDropoffPlace = useMemo(
    () => (schema.data?.fixedDropoffEndpointId ? placeForEndpoint(places, schema.data.fixedDropoffEndpointId) : null),
    [places, schema.data?.fixedDropoffEndpointId],
  );
  const gates = useMemo(
    () => (fixedDropoffPlace ? [fixedDropoffPlace] : outboundGates(places)),
    [places, fixedDropoffPlace],
  );
  const allowedSourceCount = useMemo(
    () => (fixedPickupPlace ? 1 : allowedPlaces(kind, 'source', places).length),
    [kind, places, fixedPickupPlace],
  );
  const effectiveOutboundGate = useMemo(
    () =>
      fixedDropoffPlace ??
      (outboundGate && gates.some((gate) => gate.endpointId === outboundGate.endpointId)
        ? outboundGate
        : gates.length === 1
          ? gates[0]
          : null),
    [fixedDropoffPlace, outboundGate, gates],
  );
  const locationName = (id: string | null) =>
    places.find((place) => place.storageLocationId === id)?.name ?? t('Unknown shelf');
  const allContainers = useMemo(
    () => [...new Map([...(data?.containers ?? []), ...extra].map((item) => [item.id, item])).values()],
    [data, extra],
  );
  const byId = useMemo(() => new Map(allContainers.map((item) => [item.id, item])), [allContainers]);
  const held = data?.held ?? new Set<string>();
  const readyCounts = useMemo(
    () => (data ? countEligibleByWorkflow(data.workflows, allContainers, held) : {}),
    [data, allContainers, held],
  );
  const eligible = useMemo(
    () => allContainers.filter((item) => !ineligibleReason(item, kind, held)),
    [allContainers, kind, held],
  );
  const hiddenCount = allContainers.length - eligible.length;
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle
      ? eligible.filter((item) =>
          [item.barcode, item.productName, item.productSku, item.voucher?.code ?? ''].some((v) =>
            v?.toLowerCase().includes(needle),
          ),
        )
      : eligible;
  }, [eligible, query]);
  const groups = useMemo(
    () =>
      groupMode === 'product'
        ? groupContainersByProduct(visible)
        : groupContainers(visible, kind, locationName),
    [visible, kind, places, groupMode],
  );
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedItems = useMemo(
    () =>
      selected
        .map((id) => byId.get(id))
        .filter((item): item is ContainerListItem => !!item),
    [selected, byId],
  );
  const placeByLocationId = useMemo(
    () => new Map(places.filter((p) => p.storageLocationId).map((p) => [p.storageLocationId!, p])),
    [places],
  );
  const placeByEndpointId = useMemo(
    () => new Map(places.map((p) => [p.endpointId, p])),
    [places],
  );
  const defaultInboundSource = useMemo(() => {
    if (fixedPickupPlace) return fixedPickupPlace;
    const inboundAllowed = allowedPlaces('INBOUND', 'source', places);
    return inboundAllowed.length === 1 ? inboundAllowed[0] : null;
  }, [fixedPickupPlace, places]);
  const canUsePlaceSelect =
    kind !== 'OUTBOUND' &&
    selectedItems.length >= 3 &&
    (!fixedDropoffPlace || (!fixedPickupPlace && kind !== 'INTERNAL'));
  const isPlaceSelectActive = placeSelectMode && canUsePlaceSelect;
  const activePlaceSelectedIds = useMemo(
    () => placeSelectedIds.filter((id) => selectedSet.has(id)),
    [placeSelectedIds, selectedSet],
  );
  const placeSelectedSet = useMemo(() => new Set(activePlaceSelectedIds), [activePlaceSelectedIds]);
  const togglePlaceSelected = (id: string) => {
    triggerHaptic('tap');
    setPlaceSelectedIds((prev) => (prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id]));
  };

  // Workflow from the route ("workflow" param: id, code, or kind) or the only one published.
  useEffect(() => {
    if (!data || workflowId) return;
    const wanted = String(params?.workflow || '').toLowerCase();
    const explicitAliasKind: WorkflowKind | null =
      wanted === 'inbound'
        ? 'INBOUND'
        : wanted === 'outbound'
          ? 'OUTBOUND'
          : wanted === 'reallocation' || wanted === 'internal'
            ? 'INTERNAL'
            : null;
    const match =
      data.workflows.find(
        (item) => item.id.toLowerCase() === wanted || item.code.toLowerCase() === wanted,
      ) ??
      (explicitAliasKind
        ? data.workflows.find((item) => workflowKindOf(item.code) === explicitAliasKind)
        : undefined) ??
      (wanted && workflowKindOf(wanted) !== 'OTHER'
        ? data.workflows.find((item) => workflowKindOf(item.code) === workflowKindOf(wanted))
        : undefined) ??
      (data.workflows.length === 1 ? data.workflows[0] : undefined);

    if (match) {
      setWorkflowId(match.id);
    } else {
      setWorkflowSheet(true);
    }
  }, [data, workflowId, params?.workflow]);

  useEffect(() => {
    if (!data || !workflow || !routeBarcodes.length || prefilled.current === routeKey) {
      return;
    }
    prefilled.current = routeKey;
    const wanted = routeBarcodes
      .map((code) => allContainers.find((item) => item.barcode === code))
      .filter((item): item is ContainerListItem => !!item);
    const usable = wanted.filter((item) => !ineligibleReason(item, kind, held));
    const refused = wanted.filter((item) => ineligibleReason(item, kind, held));
    const unknown = routeBarcodes.length - wanted.length;
    if (refused.length || unknown) {
      setNotice({
        tone: 'warning',
        text: [
          ...refused.map((item) =>
            t('{code}: {reason}.', {
              code: item.barcode,
              reason: t(ineligibleReason(item, kind, held) ?? ''),
            }),
          ),
          ...(unknown ? [t('{count} containers were not found.', { count: unknown })] : []),
        ].join(' '),
      });
    }
    if (!usable.length) return;
    setSelected(usable.map((item) => item.id));
    setMovements(
      Object.fromEntries(
        usable.map((item) => [
          item.id,
          { source: defaultSource(item, kind, places), destination: defaultDestination(kind, places) },
        ]),
      ),
    );
    prevStepIndexRef.current = 1;
    setPreselectedEntry(true);
    setStep('places');
  }, [data, workflow, routeKey, kind, allContainers, places]);

  const onRefreshContainers = async () => {
    triggerHaptic('tap');
    setIsRefreshing(true);
    try {
      await context.refetch();
    } finally {
      setIsRefreshing(false);
    }
  };

  const chooseWorkflow = (id: string) => {
    triggerHaptic('tap');
    if (id !== workflowId) {
      setSelected([]);
      setMovements({});
      setInputs({});
      setError(null);
      setNotice(null);
      setOutboundGate(null);
      setExpandedGroups({});
      setGroupMode('default');
      setPlaceSelectMode(false);
      setPlaceSelectedIds([]);
      changeStep('containers');
    }
    setWorkflowId(id);
    setWorkflowSheet(false);
  };

  const toggleGroupExpanded = (groupKey: string, currentExpanded: boolean) => {
    triggerHaptic('tap');
    setExpandedGroups((prev) => ({
      ...prev,
      [groupKey]: !currentExpanded,
    }));
  };

  const toggle = (item: ContainerListItem) => {
    triggerHaptic('tap');
    setSelected((previous) =>
      previous.includes(item.id)
        ? previous.filter((id) => id !== item.id)
        : [...previous, item.id],
    );
  };

  const toggleGroup = (items: ContainerListItem[]) => {
    triggerHaptic('tap');
    const all = items.every((item) => selected.includes(item.id));
    setSelected((previous) =>
      all
        ? previous.filter((id) => !items.some((item) => item.id === id))
        : [...previous, ...items.map((item) => item.id).filter((id) => !previous.includes(id))],
    );
  };

  const onScan = async (code: string) => {
    setScanner(false);
    const value = code.trim();
    let item = allContainers.find((entry) => entry.barcode === value);
    if (!item) {
      try {
        item = await getContainerWithListContext(value, data?.warehouse.id);
        setExtra((previous) => [...previous, item!]);
      } catch {
        setNotice({ tone: 'warning', text: t('{code} was not found.', { code: value }) });
        return;
      }
    }
    const reason = ineligibleReason(item, kind, held);
    if (reason) {
      setNotice({
        tone: 'warning',
        text: t('{code}: {reason}.', { code: item.barcode, reason: t(reason) }),
      });
      return;
    }
    if (!selected.includes(item.id)) setSelected((previous) => [...previous, item!.id]);
    triggerHaptic('success');
    setNotice({ tone: 'success', text: t('{code} selected.', { code: item.barcode }) });
  };

  const goPlaces = () => {
    if (!selectedItems.length) return;
    triggerHaptic('tap');
    // Fill what is known: the container's current place, the single receiving / shipping point.
    setMovements((previous) =>
      Object.fromEntries(
        selectedItems.map((item) => {
          const current = previous[item.id];
          return [
            item.id,
            {
              source: current?.source ?? defaultSource(item, kind, places),
              destination: current?.destination ?? defaultDestination(kind, places),
            },
          ];
        }),
      ),
    );
    setError(null);
    setPlaceSelectMode(false);
    setPlaceSelectedIds([]);
    changeStep('places');
  };

  const applyPlace = (place: ComposerPlace) => {
    if (!pick) return;
    triggerHaptic('success');
    const targetSet = pick.containerIds ? new Set(pick.containerIds) : null;
    setMovements((previous) => {
      const next = { ...previous };
      for (const item of selectedItems) {
        if (targetSet && !targetSet.has(item.id)) continue;
        next[item.id] = {
          ...(next[item.id] ?? { source: null, destination: null }),
          [pick.end]: place,
        };
      }
      return next;
    });
    if (isPlaceSelectActive && pick.containerIds) {
      setPlaceSelectedIds([]);
      const allDestinationsSet = selectedItems.every((item) =>
        pick.end === 'destination' && (!targetSet || targetSet.has(item.id))
          ? true
          : Boolean(movements[item.id]?.destination),
      );
      if (pick.end === 'destination' && allDestinationsSet) {
        setPlaceSelectMode(false);
      }
    }
    setPick(null);
  };

  const effectiveMovements = useMemo(() => {
    if (kind === 'OUTBOUND') {
      return Object.fromEntries(
        selectedItems.map((item) => [
          item.id,
          { source: defaultSource(item, 'OUTBOUND', places), destination: effectiveOutboundGate },
        ]),
      );
    }
    if (!fixedPickupPlace && !fixedDropoffPlace) return movements;
    return Object.fromEntries(
      selectedItems.map((item) => {
        const current = movements[item.id];
        return [
          item.id,
          {
            source: fixedPickupPlace ?? current?.source ?? null,
            destination: fixedDropoffPlace ?? current?.destination ?? null,
          },
        ];
      }),
    );
  }, [kind, movements, selectedItems, places, effectiveOutboundGate, fixedPickupPlace, fixedDropoffPlace]);

  const problems = selectedItems.map((item) =>
    kind === 'OUTBOUND'
      ? outboundMovementProblem(effectiveMovements[item.id], gates.length > 0)
      : movementProblem(effectiveMovements[item.id]),
  );
  const readyTripsCount = problems.filter((problem) => !problem).length;
  const placesReady = selectedItems.length > 0 && readyTripsCount === selectedItems.length;

  const back = () => {
    if (pending) return;
    if (receipt) {
      goBack();
      return;
    }
    if (step === 'review') changeStep('places');
    else if (step === 'places') {
      if (preselectedEntry) {
        goBack();
        return;
      }
      setPlaceSelectMode(false);
      setPlaceSelectedIds([]);
      changeStep('containers');
    } else goBack();
  };

  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (receipt) return;
    if (!pending && (step === 'containers' || (step === 'places' && preselectedEntry))) return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (pending) return true;
      if (step === 'review') {
        changeStep('places');
        return true;
      }
      if (step === 'places' && !preselectedEntry) {
        setPlaceSelectMode(false);
        setPlaceSelectedIds([]);
        changeStep('containers');
        return true;
      }
      return false;
    });
    return () => listener.remove();
  }, [pending, receipt, step, preselectedEntry, changeStep]);

  const uniqueSources = [
    ...new Set(
      selectedItems
        .map((item) => formatPlaceLabel(effectiveMovements[item.id]?.source?.name))
        .filter(Boolean),
    ),
  ];
  const uniqueDestinations = [
    ...new Set(
      selectedItems
        .map((item) => formatPlaceLabel(effectiveMovements[item.id]?.destination?.name))
        .filter(Boolean),
    ),
  ];

  const submit = async () => {
    if (lock.current || !data || !workflow || !schema.isSuccess) return;
    lock.current = true;
    setPending(true);
    setError(null);
    try {
      const details = buildDetails(selectedItems, effectiveMovements);
      const workflowInputs = parseStaffInputs(staffFields, inputs);
      const result = await submitDispatch(
        {
          warehouseId: data.warehouse.id,
          mapVersionId: data.map.id,
          workflowId: workflow.id,
          workflowInputs,
          note: null,
          details,
        },
        canStartJobs,
      );
      const started =
        canStartJobs && result.queued
          ? await startQueuedJobs(result.queued.jobs)
          : [];
      const firstBarcode = selectedItems[0]?.barcode ?? 'Container';
      const cargoLabel =
        selectedItems.length === 1
          ? `${t('1 Container')} · ${firstBarcode}`
          : `${t('{count} Containers', { count: selectedItems.length })} · ${firstBarcode} (+${selectedItems.length - 1})`;
      const routeLabel =
        uniqueSources.length === 1 && uniqueDestinations.length === 1
          ? `${uniqueSources[0]} → ${uniqueDestinations[0]}`
          : uniqueSources.length === 1
            ? `${uniqueSources[0]} → ${t('{count} destinations', { count: uniqueDestinations.length })}`
            : t('{count} routes', { count: selectedItems.length });
      triggerHaptic('success');
      invalidateTransportState(queryClient, result.created.id);
      setReceipt({
        ...result,
        started,
        summary: {
          workflowLabel: formatWorkflowDisplayName(workflow.name, workflow.code),
          cargoLabel,
          routeLabel,
        },
      });
    } catch (failure) {
      setError(
        getUserErrorMessage(
          failure,
          failure instanceof Error ? failure.message : 'The request could not be created.',
        ),
      );
    } finally {
      lock.current = false;
      setPending(false);
    }
  };

  const title = receipt
    ? 'Request Created'
    : step === 'containers'
      ? 'Choose Containers'
      : step === 'places'
        ? 'Pick-up & Drop-off'
        : 'Review Request';
  const stepIndex = step === 'containers' ? 0 : step === 'places' ? 1 : 2;
  const onAccentInk = colors.darkActionText;
  const WorkflowIcon = workflowKindIcon(kind);
  const workflowHeaderLabel = workflow
    ? formatWorkflowDisplayName(workflow.name, workflow.code)
    : 'New Transport Request';
  const headerEyebrow = receipt
    ? workflowHeaderLabel
    : `${t(workflowHeaderLabel)} · ${t('Step {current} of {total}', {
        current: stepIndex + 1,
        total: 3,
      })}`;

  if (!canStartJobs) {
    return (
      <View style={styles.screen}>
        <ScreenHeader title="New Transport Request" canGoBack onBack={goBack} />
        <EmptyState
          title="Staff & Admin Only"
          message="Creating transport requests is available to warehouse staff and administrators."
          actionTitle="Go Back"
          onAction={goBack}
        />
      </View>
    );
  }

  if (!data) {
    return (
      <View style={styles.screen}>
        <ScreenHeader title="New Transport Request" canGoBack onBack={goBack} />
        {context.isError ? (
          <EmptyState
            title="Could Not Load"
            message={getUserErrorMessage(context.error, 'The warehouse could not be loaded.')}
            actionTitle="Retry"
            onAction={() => {
              void context.refetch();
            }}
          />
        ) : (
          <SkeletonPulse style={styles.skeletonScreen}>
            <View style={styles.skeletonSearchBar} />
            <View style={styles.groupedSurface}>
              {[0, 1, 2].map((slot) => (
                <React.Fragment key={slot}>
                  {slot > 0 ? <View style={styles.containerDivider} /> : null}
                  <View style={styles.skeletonContainerRow}>
                    <View style={styles.skeletonCheck} />
                    <View style={styles.skeletonTextCol}>
                      <View style={[styles.skeletonBar, styles.skeletonCode]} />
                      <View style={[styles.skeletonBar, styles.skeletonMeta]} />
                    </View>
                  </View>
                </React.Fragment>
              ))}
            </View>
          </SkeletonPulse>
        )}
      </View>
    );
  }

  const allHaveSource = selectedItems.every((item) => Boolean(effectiveMovements[item.id]?.source));
  const showSourceBulk =
    !fixedPickupPlace &&
    kind !== 'OUTBOUND' &&
    !(kind === 'INTERNAL' && allHaveSource) &&
    !(kind === 'INBOUND' && allowedSourceCount <= 1 && allHaveSource);
  const showDestinationBulk = !fixedDropoffPlace;

  const canEditSourceFor = (movement: Movement | undefined): boolean => {
    if (fixedPickupPlace) return false;
    if ((kind === 'INTERNAL' || kind === 'OUTBOUND') && movement?.source) return false;
    if (kind === 'INBOUND' && allowedSourceCount <= 1 && movement?.source) return false;
    return true;
  };

  const commonSourceLabel = uniqueSources.length === 1 ? uniqueSources[0] : null;
  const commonDestinationLabel = uniqueDestinations.length === 1 ? uniqueDestinations[0] : null;
  const unsetDestinationIds = selectedItems
    .filter((item) => !effectiveMovements[item.id]?.destination)
    .map((item) => item.id);
  const selectedSubsetCount = activePlaceSelectedIds.length;
  const subsetDestinations = [
    ...new Set(
      activePlaceSelectedIds
        .map((id) => formatPlaceLabel(effectiveMovements[id]?.destination?.name))
        .filter(Boolean),
    ),
  ];
  const subsetSources = [
    ...new Set(
      activePlaceSelectedIds
        .map((id) => formatPlaceLabel(effectiveMovements[id]?.source?.name))
        .filter(Boolean),
    ),
  ];
  const subsetDestLabel =
    selectedSubsetCount > 0 &&
    subsetDestinations.length === 1 &&
    activePlaceSelectedIds.every((id) => Boolean(effectiveMovements[id]?.destination))
      ? subsetDestinations[0]
      : null;
  const subsetSourceLabel =
    selectedSubsetCount > 0 &&
    subsetSources.length === 1 &&
    activePlaceSelectedIds.every((id) => Boolean(effectiveMovements[id]?.source))
      ? subsetSources[0]
      : null;

  const pickTargetItems = pick
    ? pick.containerIds
      ? selectedItems.filter((item) => pick.containerIds!.includes(item.id))
      : selectedItems
    : [];
  const pickTargetEndpoints = pick
    ? [
        ...new Set(
          pickTargetItems
            .map((item) => effectiveMovements[item.id]?.[pick.end]?.endpointId)
            .filter((id): id is string => Boolean(id)),
        ),
      ]
    : [];
  const activePickEndpointId =
    pick &&
    pickTargetEndpoints.length === 1 &&
    pickTargetItems.every((item) => Boolean(effectiveMovements[item.id]?.[pick.end]?.endpointId))
      ? pickTargetEndpoints[0]
      : null;

  const excludedPickEndpoints = pick
    ? excludedEndpointsForPick(selectedItems, effectiveMovements, pick.end, pick.containerIds)
    : new Set<string>();

  const pickAllowedPlaces = pick
    ? availablePlacesForPick(allowedPlaces(kind, pick.end, places), excludedPickEndpoints)
    : [];
  const pickSuggestedPlaces = pick
    ? availablePlacesForPick(suggestedPlaces(kind, pick.end, places), excludedPickEndpoints)
    : [];

  const reviewCountLabel =
    selectedItems.length === 1
      ? t('1 Container')
      : t('{count} Containers', { count: selectedItems.length });
  const reviewSummaryText =
    uniqueSources.length === 1 && uniqueDestinations.length === 1
      ? `${reviewCountLabel} · ${uniqueSources[0]} → ${uniqueDestinations[0]}`
      : reviewCountLabel;

  const defaultGroupTabLabel =
    kind === 'INTERNAL'
      ? t('By Shelf')
      : kind === 'INBOUND' || kind === 'OUTBOUND'
        ? t('By Voucher')
        : t('All');

  const isSingleInboundGate = kind === 'INBOUND' && allowedSourceCount <= 1;

  return (
    <View style={styles.screen}>
      <ScreenHeader title={title} subtitle={headerEyebrow} canGoBack onBack={back} />

      {receipt ? (
        <ReceiptView
          receipt={receipt}
          language={language}
          canRetryQueue={canStartJobs && !receipt.queued && Boolean(receipt.queueError)}
          onRetryQueue={async () => {
            const queued = await queueTransportRequest(receipt.created.id);
            const started = canStartJobs ? await startQueuedJobs(queued.jobs) : [];
            invalidateTransportState(queryClient, receipt.created.id);
            setReceipt((current) =>
              current ? { ...current, queued, queueError: null, started } : current,
            );
          }}
          onOpenJob={(jobId) => {
            replace('transport_detail', { requestId: receipt.created.id });
            navigate('job_detail', { jobId });
          }}
          onOpenRequest={() => replace('transport_detail', { requestId: receipt.created.id })}
          onDone={goBack}
        />
      ) : (
        <>
          {/* Flush monochrome 3-segment GPU sweeping progress bar + micro-caps step labels */}
          <View style={styles.progressTrack}>
            {[0, 1, 2].map((index) => (
              <AnimatedProgressSegment
                key={index}
                active={index <= stepIndex}
                reducedMotion={reducedMotion}
                trackStyle={styles.progressSegment}
                fillStyle={styles.progressSegmentFill}
              />
            ))}
          </View>
          <View style={styles.stepLabelsRow}>
            {([
              { key: 'containers', label: 'Containers' },
              { key: 'places', label: 'Route' },
              { key: 'review', label: 'Review' },
            ] as const).map((entry, index) => {
              const isDone = index < stepIndex;
              const isActive = index === stepIndex;
              const canJumpBack = isDone && !pending;
              const content = (
                <>
                  {isDone ? (
                    <Check size={11} color={colors.successText} strokeWidth={2.8} />
                  ) : (
                    <Text
                      mono
                      color={isActive ? 'textPrimary' : 'textMuted'}
                      style={styles.stepLabelNum}
                    >
                      {index + 1}
                    </Text>
                  )}
                  <Text
                    variant="caption"
                    color={isActive ? 'textPrimary' : 'textMuted'}
                    numberOfLines={1}
                    style={[styles.stepLabelText, isActive && styles.stepLabelTextActive]}
                  >
                    {entry.label}
                  </Text>
                </>
              );
              if (canJumpBack) {
                return (
                  <Pressable
                    key={entry.key}
                    onPress={() => {
                      triggerHaptic('tap');
                      if (entry.key === 'containers') {
                        setPlaceSelectMode(false);
                        setPlaceSelectedIds([]);
                      }
                      changeStep(entry.key);
                    }}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t(entry.label)}
                    style={({ pressed }) => [styles.stepLabelItem, pressed && { opacity: 0.65 }]}
                  >
                    {content}
                  </Pressable>
                );
              }
              return (
                <View key={entry.key} style={styles.stepLabelItem}>
                  {content}
                </View>
              );
            })}
          </View>

          {step === 'containers' ? (
            <AnimatedStepBody
              key="step-containers"
              direction={stepDirRef.current}
              animateEnter={hasTransitionedStepRef.current}
              reducedMotion={reducedMotion}
              style={styles.stepBody}
            >
              <View style={styles.toolbar}>
                {(() => {
                  const switcherTone = workflowKindTone(kind, colors);
                  return (
                    <Pressable
                      style={({ pressed }) => [
                        styles.workflowSwitcher,
                        pressed && styles.surfacePressed,
                      ]}
                      onPress={() => {
                        triggerHaptic('tap');
                        setWorkflowSheet(true);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="Change workflow"
                    >
                      <View
                        style={[
                          styles.workflowSwitcherIconWell,
                          { backgroundColor: switcherTone.bg, borderColor: switcherTone.border },
                        ]}
                      >
                        <WorkflowIcon size={15} color={switcherTone.icon} strokeWidth={2.1} />
                      </View>
                      <Text
                        variant="bodyMedium"
                        color={colors.textPrimary}
                        numberOfLines={1}
                        style={styles.workflowSwitcherTitle}
                      >
                        {workflow ? t(WORKFLOW_KIND_TITLE[kind]) : t('Choose what to do')}
                      </Text>
                      <CurvedChevronDown size={15} color={colors.textMuted} />
                    </Pressable>
                  );
                })()}

                {workflow ? (
                  <SegmentedControl
                    value={groupMode}
                    onChange={(next) => {
                      triggerHaptic('tap');
                      setGroupMode(next);
                      setExpandedGroups({});
                    }}
                    accessibilityLabel="Group containers by"
                    options={[
                      { label: defaultGroupTabLabel, value: 'default' },
                      { label: t('By Product'), value: 'product' },
                    ]}
                  />
                ) : null}

                <View style={styles.searchRow}>
                  <TextField
                    value={query}
                    onChangeText={setQuery}
                    placeholder="Barcode, product or voucher"
                    leftIcon={<Search size={16} color={colors.textMuted} />}
                    showClearButton
                    autoCorrect={false}
                    autoCapitalize="none"
                    returnKeyType="search"
                    containerStyle={styles.searchField}
                    accessibilityLabel="Search containers"
                  />
                  <Pressable
                    style={({ pressed }) => [
                      styles.scanButton,
                      pressed && styles.scanButtonPressed,
                    ]}
                    onPress={() => {
                      triggerHaptic('tap');
                      setScanner(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Scan a container"
                  >
                    <ScanLine size={20} color={colors.textPrimary} />
                  </Pressable>
                </View>

                {notice ? (
                  <View
                    style={[
                      styles.noticeBanner,
                      notice.tone === 'success' ? styles.noticeSuccess : styles.noticeWarning,
                    ]}
                  >
                    {notice.tone === 'success' ? (
                      <CheckCircle2 size={16} color={colors.successText} />
                    ) : (
                      <CircleAlert size={16} color={colors.warningText} />
                    )}
                    <Text
                      variant="caption"
                      color={notice.tone === 'success' ? colors.successText : colors.warningText}
                      style={styles.noticeText}
                    >
                      {notice.text}
                    </Text>
                    <Pressable
                      onPress={() => setNotice(null)}
                      hitSlop={10}
                      accessibilityRole="button"
                      accessibilityLabel="Dismiss"
                    >
                      <X
                        size={14}
                        color={notice.tone === 'success' ? colors.successText : colors.warningText}
                      />
                    </Pressable>
                  </View>
                ) : null}
              </View>

              <FlatList
                data={workflow ? groups : []}
                keyExtractor={(group) => `${groupMode}:${group.key}`}
                style={styles.listFlex}
                contentContainerStyle={[
                  styles.listContent,
                  !groups.length && styles.listEmptyGrow,
                ]}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                refreshControl={
                  <RefreshControl
                    refreshing={isRefreshing}
                    onRefresh={onRefreshContainers}
                    tintColor={colors.textPrimary}
                    colors={[colors.textPrimary]}
                  />
                }
                ListEmptyComponent={
                  workflow ? (
                    <View style={styles.emptyWrap}>
                      <EmptyState
                        compact
                        title="No Containers To Move"
                        message={
                          query
                            ? 'Nothing matches this search.'
                            : `${t(KIND_HINT[kind])}${
                                hiddenCount
                                  ? ` ${t('{count} other containers are hidden.', { count: hiddenCount })}`
                                  : ''
                              }`
                        }
                        actionTitle={query ? 'Clear' : undefined}
                        actionVariant="secondary"
                        onAction={query ? () => setQuery('') : undefined}
                      />
                    </View>
                  ) : undefined
                }
                renderItem={({ item: group }) => {
                  const all = group.items.every((item) => selectedSet.has(item.id));
                  const selectedInGroup = group.items.filter((item) => selectedSet.has(item.id)).length;
                  const isExpanded =
                    query.trim().length > 0
                      ? true
                      : (expandedGroups[group.key] ?? groups.length === 1);
                  const groupTitle =
                    groupMode === 'default' && kind === 'INTERNAL'
                      ? formatPlaceLabel(group.title)
                      : group.title;

                  return (
                    <View style={styles.groupedSurface}>
                      <Pressable
                        onPress={() => toggleGroupExpanded(group.key, isExpanded)}
                        accessibilityRole="button"
                        accessibilityState={{ expanded: isExpanded }}
                        accessibilityLabel={`${groupTitle}, ${group.items.length}`}
                        style={({ pressed }) => [
                          styles.accordionHeader,
                          pressed && styles.surfacePressed,
                        ]}
                      >
                        <Text
                          variant="bodyMedium"
                          fontWeight="600"
                          color="textPrimary"
                          numberOfLines={1}
                          style={styles.accordionTitle}
                        >
                          {groupTitle}
                        </Text>

                        {selectedInGroup > 0 ? (
                          <View style={styles.countBadgeActive}>
                            <Text
                              variant="caption"
                              color={onAccentInk}
                              fontWeight="600"
                              style={styles.tabularNums}
                            >
                              {`${selectedInGroup}/${group.items.length}`}
                            </Text>
                          </View>
                        ) : (
                          <Text
                            variant="caption"
                            color="textSecondary"
                            style={styles.tabularNums}
                          >
                            {group.items.length}
                          </Text>
                        )}

                        <RotatingAccordionChevron
                          expanded={isExpanded}
                          color={colors.textPrimary}
                          reducedMotion={reducedMotion}
                        />
                      </Pressable>

                      {isExpanded ? (
                        <>
                          {group.items.length > 1 ? (
                            <View style={styles.groupUtilityRow}>
                              <Pressable
                                onPress={() => toggleGroup(group.items)}
                                hitSlop={{ top: 6, bottom: 6, left: 10, right: 6 }}
                                style={({ pressed }) => [
                                  styles.groupUtilityBtn,
                                  pressed && styles.textActionPressed,
                                ]}
                                accessibilityRole="button"
                                accessibilityLabel={`${all ? t('Clear') : t('Select All')} ${groupTitle}`}
                              >
                                <Text variant="label" color="textPrimary" fontWeight="600">
                                  {all ? 'Clear' : 'Select All'}
                                </Text>
                              </Pressable>
                            </View>
                          ) : null}

                          {group.items.map((item, idx) => {
                            const on = selectedSet.has(item.id);
                            const prevOn = idx > 0 && selectedSet.has(group.items[idx - 1].id);
                            const rawSourcePlace =
                              kind === 'INBOUND'
                                ? (item.currentEndpointId ? placeByEndpointId.get(item.currentEndpointId) : null) ?? defaultInboundSource
                                : (item.currentStorageLocationId ? placeByLocationId.get(item.currentStorageLocationId) : null) ??
                                  (item.currentEndpointId ? placeByEndpointId.get(item.currentEndpointId) : null);
                            const sourcePlace = formatPlaceLabel(rawSourcePlace?.name);
                            const showProductLine = !(groupMode === 'product');
                            const showPlaceRight =
                              groupMode === 'product'
                                ? true
                                : kind === 'INTERNAL'
                                  ? false
                                  : isSingleInboundGate
                                    ? !sourcePlace
                                    : true;

                            return (
                              <React.Fragment key={item.id}>
                                {idx === 0 ? (
                                  <View style={styles.containerFullDivider} />
                                ) : (
                                  <View
                                    style={[
                                      styles.containerDividerWrap,
                                      on && prevOn && styles.containerRowOn,
                                    ]}
                                  >
                                    <View style={styles.containerDivider} />
                                  </View>
                                )}
                                <Pressable
                                  onPress={() => toggle(item)}
                                  accessibilityRole="checkbox"
                                  accessibilityState={{ checked: on }}
                                  style={({ pressed }) => [
                                    styles.containerRow,
                                    on && styles.containerRowOn,
                                    pressed && !on && styles.surfacePressed,
                                  ]}
                                >
                                  <AnimatedCheckBox
                                    checked={on}
                                    baseStyle={styles.check}
                                    activeStyle={styles.checkOn}
                                    iconColor={onAccentInk}
                                    strokeWidth={3}
                                    reducedMotion={reducedMotion}
                                  />

                                  <View style={styles.containerInfo}>
                                    <Text variant="code" fontWeight="700" numberOfLines={1}>
                                      {item.barcode}
                                    </Text>
                                    {showProductLine ? (
                                      <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                        {item.productName}
                                      </Text>
                                    ) : null}
                                  </View>

                                  {showPlaceRight ? (
                                    <Text
                                      variant="caption"
                                      color="textSecondary"
                                      numberOfLines={1}
                                      style={styles.placeRightLabel}
                                    >
                                      {sourcePlace || t('Not placed')}
                                    </Text>
                                  ) : null}
                                </Pressable>
                              </React.Fragment>
                            );
                          })}
                        </>
                      ) : null}
                    </View>
                  );
                }}
              />

              <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 14) }]}>
                <Text variant="bodyMedium" fontWeight="600" style={styles.tabularNums}>
                  {t('{count} selected', { count: selectedItems.length })}
                </Text>
                <Button
                  title="Next"
                  icon={CurvedArrowRight}
                  iconPosition="right"
                  disabled={!selectedItems.length || !workflow}
                  onPress={goPlaces}
                />
              </View>
            </AnimatedStepBody>
          ) : null}

          {step === 'places' ? (
            <AnimatedStepBody
              key="step-places"
              direction={stepDirRef.current}
              animateEnter={true}
              reducedMotion={reducedMotion}
              style={styles.stepBody}
            >
              <ScrollView
                style={styles.listFlex}
                contentContainerStyle={styles.listContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
                {schema.isPending ? (
                  <View style={styles.warningBox}>
                    <ActivityIndicator size="small" color={colors.textSecondary} />
                    <Text variant="caption" color="textSecondary" style={{ flex: 1 }}>
                      {t('Loading workflow requirements…')}
                    </Text>
                  </View>
                ) : schema.isError ? (
                  <View style={styles.errorBox}>
                    <CircleAlert size={16} color={colors.dangerText} />
                    <Text variant="caption" color="dangerText" style={{ flex: 1 }}>
                      {getUserErrorMessage(schema.error, 'Workflow input schema could not be loaded.')}
                    </Text>
                    <Button
                      title="Retry"
                      variant="secondary"
                      size="sm"
                      onPress={() => {
                        void schema.refetch();
                      }}
                    />
                  </View>
                ) : null}
                {kind === 'OUTBOUND' ? (
                  <>
                    <View style={styles.sectionBlock}>
                      <Text variant="label" color="textSecondary" style={styles.sectionEyebrow}>
                        Outbound Gate
                      </Text>
                      {gates.length === 0 ? (
                        <View style={styles.warningBox}>
                          <CircleAlert size={16} color={colors.warningText} />
                          <Text variant="caption" color="warningText" style={{ flex: 1 }}>
                            No outbound point is configured on this map.
                          </Text>
                        </View>
                      ) : gates.length === 1 && effectiveOutboundGate ? (
                        <View style={styles.staticGateCard}>
                          <MapPin size={18} color={colors.textSecondary} />
                          <View style={{ flex: 1, gap: 2 }}>
                            <Text variant="bodyMedium" fontWeight="600">
                              {formatPlaceLabel(effectiveOutboundGate.name)}
                            </Text>
                            <Text variant="caption" color="textSecondary">
                              {t('Station')}
                            </Text>
                          </View>
                          <CheckCircle2 size={18} color={colors.success} />
                        </View>
                      ) : (
                        <PlaceButton
                          label="Outbound Gate"
                          place={effectiveOutboundGate}
                          onPress={() => setGatePickerOpen(true)}
                        />
                      )}
                    </View>

                    <View style={styles.sectionBlock}>
                      <Text variant="label" color="textSecondary" style={styles.sectionEyebrow}>
                        {t('Containers ({count})', { count: selectedItems.length })}
                      </Text>
                      <View style={styles.groupedSurface}>
                        {selectedItems.map((item, index) => {
                          const movement = effectiveMovements[item.id];
                          const problem = problems[index];
                          const sourceMissing = !movement?.source;
                          const routeRight = movement?.destination?.name
                            ? formatPlaceLabel(movement.destination.name)
                            : t('Outbound Gate');
                          const levelSuffix =
                            item.currentLevelNo != null
                              ? ` · ${t('Level {level}', { level: item.currentLevelNo })}`
                              : '';

                          return (
                            <React.Fragment key={item.id}>
                              {index > 0 ? <View style={styles.insetRowDivider} /> : null}
                              <View style={styles.tripRow}>
                                <View style={styles.tripTopRow}>
                                  <Text variant="code" fontWeight="700" numberOfLines={1}>
                                    {item.barcode}
                                  </Text>
                                  <Text
                                    variant="caption"
                                    color="textSecondary"
                                    numberOfLines={1}
                                    style={styles.tripProductText}
                                  >
                                    {item.productName}
                                  </Text>
                                  {problem ? (
                                    <CircleAlert size={16} color={colors.warning} />
                                  ) : (
                                    <Check size={16} color={colors.success} strokeWidth={2.2} />
                                  )}
                                </View>

                                <View style={styles.tripRouteRow}>
                                  <Text
                                    variant="bodyMedium"
                                    color={sourceMissing ? 'warningText' : 'textSecondary'}
                                    numberOfLines={1}
                                    style={{ flexShrink: 1 }}
                                  >
                                    {movement?.source
                                      ? `${formatPlaceLabel(movement.source.name)}${levelSuffix}`
                                      : t('Location Unavailable On This Map')}
                                  </Text>
                                  <ArrowRight size={13} color={colors.textMuted} />
                                  <Text
                                    variant="bodyMedium"
                                    color="textPrimary"
                                    fontWeight="600"
                                    numberOfLines={1}
                                    style={{ flexShrink: 1 }}
                                  >
                                    {routeRight}
                                  </Text>
                                </View>

                                {problem && !sourceMissing ? (
                                  <Text variant="caption" color="warningText">
                                    {t(problem)}
                                  </Text>
                                ) : null}
                              </View>
                            </React.Fragment>
                          );
                        })}
                      </View>
                    </View>
                  </>
                ) : (
                  <>
                    {selectedItems.length > 1 && (showSourceBulk || showDestinationBulk) ? (
                      <View style={styles.groupedSurface}>
                        {showSourceBulk ? (
                          <>
                            <Pressable
                              disabled={isPlaceSelectActive && selectedSubsetCount === 0}
                              onPress={() => {
                                triggerHaptic('tap');
                                setPick({
                                  end: 'source',
                                  containerIds: isPlaceSelectActive ? activePlaceSelectedIds : null,
                                });
                              }}
                              accessibilityRole="button"
                              accessibilityLabel={
                                isPlaceSelectActive
                                  ? selectedSubsetCount > 0
                                    ? t('Pick up {count} from', { count: selectedSubsetCount })
                                    : t('Pick up selected from')
                                  : t('Pick up all from')
                              }
                              style={({ pressed }) => [
                                styles.bulkActionRow,
                                isPlaceSelectActive &&
                                  selectedSubsetCount === 0 &&
                                  styles.bulkActionRowDisabled,
                                pressed && styles.surfacePressed,
                              ]}
                            >
                              <MapPin size={18} color={colors.textPrimary} strokeWidth={1.9} />
                              <Text variant="bodyMedium" fontWeight="500" numberOfLines={1} style={styles.bulkActionLabel}>
                                {isPlaceSelectActive
                                  ? selectedSubsetCount > 0
                                    ? t('Pick up {count} from', { count: selectedSubsetCount })
                                    : t('Pick up selected from')
                                  : t('Pick up all from')}
                              </Text>
                              <Text
                                variant="bodyMedium"
                                fontWeight={
                                  (isPlaceSelectActive ? subsetSourceLabel : commonSourceLabel)
                                    ? '600'
                                    : '400'
                                }
                                color={
                                  (isPlaceSelectActive ? subsetSourceLabel : commonSourceLabel)
                                    ? 'textPrimary'
                                    : 'textMuted'
                                }
                                numberOfLines={1}
                                style={styles.bulkActionValue}
                              >
                                {isPlaceSelectActive
                                  ? selectedSubsetCount === 0
                                    ? t('Select containers')
                                    : (subsetSourceLabel ?? t('Select'))
                                  : (commonSourceLabel ?? t('Select'))}
                              </Text>
                              <CurvedChevronRight size={16} color={colors.textPrimary} />
                            </Pressable>
                            {showDestinationBulk ? <View style={styles.bulkDivider} /> : null}
                          </>
                        ) : null}

                        {showDestinationBulk ? (
                          <Pressable
                            disabled={isPlaceSelectActive && selectedSubsetCount === 0}
                            onPress={() => {
                              triggerHaptic('tap');
                              setPick({
                                end: 'destination',
                                containerIds: isPlaceSelectActive ? activePlaceSelectedIds : null,
                              });
                            }}
                            accessibilityRole="button"
                            accessibilityLabel={
                              isPlaceSelectActive
                                ? selectedSubsetCount > 0
                                  ? t('Deliver {count} to', { count: selectedSubsetCount })
                                  : t('Deliver selected to')
                                : t('Deliver all to')
                            }
                            style={({ pressed }) => [
                              styles.bulkActionRow,
                              isPlaceSelectActive &&
                                selectedSubsetCount === 0 &&
                                styles.bulkActionRowDisabled,
                              pressed && styles.surfacePressed,
                            ]}
                          >
                            <MapPin size={18} color={colors.textPrimary} strokeWidth={1.9} />
                            <Text variant="bodyMedium" fontWeight="500" numberOfLines={1} style={styles.bulkActionLabel}>
                              {isPlaceSelectActive
                                ? selectedSubsetCount > 0
                                  ? t('Deliver {count} to', { count: selectedSubsetCount })
                                  : t('Deliver selected to')
                                : t('Deliver all to')}
                            </Text>
                            <Text
                              variant="bodyMedium"
                              fontWeight={
                                (isPlaceSelectActive ? subsetDestLabel : commonDestinationLabel)
                                  ? '600'
                                  : '400'
                              }
                              color={
                                (isPlaceSelectActive ? subsetDestLabel : commonDestinationLabel)
                                  ? 'textPrimary'
                                  : 'textMuted'
                              }
                              numberOfLines={1}
                              style={styles.bulkActionValue}
                            >
                              {isPlaceSelectActive
                                ? selectedSubsetCount === 0
                                  ? t('Select containers')
                                  : (subsetDestLabel ?? t('Select'))
                                : (commonDestinationLabel ?? t('Select'))}
                            </Text>
                            <CurvedChevronRight size={16} color={colors.textPrimary} />
                          </Pressable>
                        ) : null}
                      </View>
                    ) : null}

                    <View style={styles.sectionBlock}>
                      <View style={styles.sectionHeaderRow}>
                        <Text variant="label" color="textSecondary" style={styles.sectionEyebrowNoPad}>
                          {t('Containers ({count})', { count: selectedItems.length })}
                        </Text>
                        {canUsePlaceSelect ? (
                          !isPlaceSelectActive ? (
                            <Pressable
                              onPress={() => {
                                triggerHaptic('tap');
                                setPlaceSelectedIds([]);
                                setPlaceSelectMode(true);
                              }}
                              hitSlop={8}
                              accessibilityRole="button"
                              accessibilityLabel={t('Select')}
                              style={({ pressed }) => [
                                styles.headerActionButton,
                                pressed && { opacity: 0.6 },
                              ]}
                            >
                              <Text variant="caption" color="textPrimary" fontWeight="600">
                                Select
                              </Text>
                            </Pressable>
                          ) : (
                            <View style={styles.headerActionRow}>
                              {unsetDestinationIds.length > 0 &&
                              !unsetDestinationIds.every((id) => placeSelectedSet.has(id)) ? (
                                <Pressable
                                  onPress={() => {
                                    triggerHaptic('tap');
                                    setPlaceSelectedIds(unsetDestinationIds);
                                  }}
                                  hitSlop={8}
                                  accessibilityRole="button"
                                  accessibilityLabel={t('Select unset')}
                                  style={({ pressed }) => [
                                    styles.headerActionButton,
                                    pressed && { opacity: 0.6 },
                                  ]}
                                >
                                  <Text variant="caption" color="textSecondary" fontWeight="600">
                                    Select unset
                                  </Text>
                                </Pressable>
                              ) : activePlaceSelectedIds.length > 0 ? (
                                <Pressable
                                  onPress={() => {
                                    triggerHaptic('tap');
                                    setPlaceSelectedIds([]);
                                  }}
                                  hitSlop={8}
                                  accessibilityRole="button"
                                  accessibilityLabel={t('Clear')}
                                  style={({ pressed }) => [
                                    styles.headerActionButton,
                                    pressed && { opacity: 0.6 },
                                  ]}
                                >
                                  <Text variant="caption" color="textSecondary" fontWeight="600">
                                    Clear
                                  </Text>
                                </Pressable>
                              ) : null}
                              <Pressable
                                onPress={() => {
                                  triggerHaptic('tap');
                                  setPlaceSelectMode(false);
                                  setPlaceSelectedIds([]);
                                }}
                                hitSlop={8}
                                accessibilityRole="button"
                                accessibilityLabel={t('Done')}
                                style={({ pressed }) => [
                                  styles.headerActionButton,
                                  pressed && { opacity: 0.6 },
                                ]}
                              >
                                <Text variant="caption" color="textPrimary" fontWeight="700">
                                  Done
                                </Text>
                              </Pressable>
                            </View>
                          )
                        ) : null}
                      </View>

                      <View style={styles.groupedSurface}>
                        {selectedItems.map((item, index) => {
                          const movement = effectiveMovements[item.id];
                          const canEditSource = canEditSourceFor(movement);
                          const sameEndpointConflict = Boolean(
                            movement?.source &&
                              movement?.destination &&
                              movement.source.endpointId === movement.destination.endpointId,
                          );
                          const missingFixedSource = !canEditSource && !movement?.source;
                          const sourceText = movement?.source
                            ? formatPlaceLabel(movement.source.name)
                            : canEditSource
                              ? t('Select')
                              : t('Location Unavailable On This Map');
                          const destText = movement?.destination
                            ? formatPlaceLabel(movement.destination.name)
                            : t('Select shelf');

                          if (isPlaceSelectActive) {
                            const isChecked = placeSelectedSet.has(item.id);
                            return (
                              <React.Fragment key={item.id}>
                                {index > 0 ? <View style={styles.selectRowDivider} /> : null}
                                <Pressable
                                  onPress={() => togglePlaceSelected(item.id)}
                                  accessibilityRole="checkbox"
                                  accessibilityState={{ checked: isChecked }}
                                  accessibilityLabel={`${item.barcode}, ${sourceText} to ${destText}`}
                                  style={({ pressed }) => [
                                    styles.tripSelectRow,
                                    isChecked && styles.containerRowOn,
                                    pressed && styles.surfacePressed,
                                  ]}
                                >
                                  <AnimatedCheckBox
                                    checked={isChecked}
                                    baseStyle={styles.check}
                                    activeStyle={styles.checkOn}
                                    iconColor={onAccentInk}
                                    strokeWidth={2.6}
                                    reducedMotion={reducedMotion}
                                  />

                                  <View style={styles.tripRowBody}>
                                    <View style={styles.tripTopRow}>
                                      <Text
                                        variant="code"
                                        fontWeight="700"
                                        numberOfLines={1}
                                        style={styles.tabularNums}
                                      >
                                        {item.barcode}
                                      </Text>
                                      <Text
                                        variant="caption"
                                        color="textSecondary"
                                        numberOfLines={1}
                                        style={styles.tripProductText}
                                      >
                                        {item.productName}
                                      </Text>
                                    </View>

                                    <View style={styles.tripRouteRow}>
                                      <Text
                                        variant="bodyMedium"
                                        color={missingFixedSource ? 'warningText' : 'textSecondary'}
                                        numberOfLines={1}
                                        style={{ flexShrink: 1 }}
                                      >
                                        {sourceText}
                                      </Text>
                                      <ArrowRight size={13} color={colors.textMuted} />
                                      <Text
                                        variant="bodyMedium"
                                        fontWeight={movement?.destination ? '600' : '500'}
                                        color={
                                          sameEndpointConflict
                                            ? 'warningText'
                                            : movement?.destination
                                              ? 'textPrimary'
                                              : 'textMuted'
                                        }
                                        numberOfLines={1}
                                        style={{ flexShrink: 1 }}
                                      >
                                        {destText}
                                      </Text>
                                    </View>

                                    {sameEndpointConflict ? (
                                      <Text variant="caption" color="warningText">
                                        Pick-up and drop-off must differ
                                      </Text>
                                    ) : null}
                                  </View>
                                </Pressable>
                              </React.Fragment>
                            );
                          }

                          if (!canEditSource) {
                            const destEditable = !fixedDropoffPlace;
                            return (
                              <React.Fragment key={item.id}>
                                {index > 0 ? <View style={styles.insetRowDivider} /> : null}
                                <Pressable
                                  disabled={!destEditable}
                                  onPress={() => {
                                    if (!destEditable) return;
                                    triggerHaptic('tap');
                                    setPick({ end: 'destination', containerIds: [item.id] });
                                  }}
                                  accessibilityRole={destEditable ? 'button' : 'text'}
                                  accessibilityLabel={`${item.barcode}, ${sourceText} to ${destText}`}
                                  style={({ pressed }) => [
                                    styles.tripRow,
                                    destEditable && pressed && styles.surfacePressed,
                                  ]}
                                >
                                  <View style={styles.tripTopRow}>
                                    <Text
                                      variant="code"
                                      fontWeight="700"
                                      numberOfLines={1}
                                      style={styles.tabularNums}
                                    >
                                      {item.barcode}
                                    </Text>
                                    <Text
                                      variant="caption"
                                      color="textSecondary"
                                      numberOfLines={1}
                                      style={styles.tripProductText}
                                    >
                                      {item.productName}
                                    </Text>
                                    {destEditable ? (
                                      <CurvedChevronRight size={16} color={colors.textPrimary} />
                                    ) : null}
                                  </View>

                                  <View style={styles.tripRouteRow}>
                                    <Text
                                      variant="bodyMedium"
                                      color={missingFixedSource ? 'warningText' : 'textSecondary'}
                                      numberOfLines={1}
                                      style={{ flexShrink: 1 }}
                                    >
                                      {sourceText}
                                    </Text>
                                    <ArrowRight size={13} color={colors.textMuted} />
                                    <Text
                                      variant="bodyMedium"
                                      fontWeight={movement?.destination ? '600' : '500'}
                                      color={
                                        sameEndpointConflict
                                          ? 'warningText'
                                          : movement?.destination
                                            ? 'textPrimary'
                                            : 'textMuted'
                                      }
                                      numberOfLines={1}
                                      style={{ flexShrink: 1 }}
                                    >
                                      {destText}
                                    </Text>
                                  </View>

                                  {sameEndpointConflict ? (
                                    <Text variant="caption" color="warningText">
                                      Pick-up and drop-off must differ
                                    </Text>
                                  ) : null}
                                </Pressable>
                              </React.Fragment>
                            );
                          }

                          return (
                            <React.Fragment key={item.id}>
                              {index > 0 ? <View style={styles.insetRowDivider} /> : null}
                              <View style={styles.tripRow}>
                                <View style={styles.tripTopRow}>
                                  <Text
                                    variant="code"
                                    fontWeight="700"
                                    numberOfLines={1}
                                    style={styles.tabularNums}
                                  >
                                    {item.barcode}
                                  </Text>
                                  <Text
                                    variant="caption"
                                    color="textSecondary"
                                    numberOfLines={1}
                                    style={styles.tripProductText}
                                  >
                                    {item.productName}
                                  </Text>
                                </View>

                                <View style={styles.inlineNodesBox}>
                                  <Pressable
                                    onPress={() => {
                                      triggerHaptic('tap');
                                      setPick({ end: 'source', containerIds: [item.id] });
                                    }}
                                    accessibilityRole="button"
                                    accessibilityLabel={`${t('Pick up at')}: ${sourceText}`}
                                    style={({ pressed }) => [
                                      styles.inlineNodeRow,
                                      pressed && styles.inlineNodePressed,
                                    ]}
                                  >
                                    <Text variant="caption" color="textSecondary" style={styles.inlineRole}>
                                      Pick-up
                                    </Text>
                                    <Text
                                      variant="bodyMedium"
                                      fontWeight={movement?.source ? '600' : '500'}
                                      color={movement?.source ? 'textPrimary' : 'textMuted'}
                                      numberOfLines={1}
                                      style={styles.inlinePlaceValue}
                                    >
                                      {sourceText}
                                    </Text>
                                    <CurvedChevronRight size={15} color={colors.textPrimary} />
                                  </Pressable>

                                  <View style={styles.inlineNodeDivider} />

                                  <Pressable
                                    disabled={Boolean(fixedDropoffPlace)}
                                    onPress={() => {
                                      if (fixedDropoffPlace) return;
                                      triggerHaptic('tap');
                                      setPick({ end: 'destination', containerIds: [item.id] });
                                    }}
                                    accessibilityRole={fixedDropoffPlace ? 'text' : 'button'}
                                    accessibilityLabel={`${t('Deliver to')}: ${destText}`}
                                    style={({ pressed }) => [
                                      styles.inlineNodeRow,
                                      !fixedDropoffPlace && pressed && styles.inlineNodePressed,
                                    ]}
                                  >
                                    <Text variant="caption" color="textSecondary" style={styles.inlineRole}>
                                      Drop-off
                                    </Text>
                                    <Text
                                      variant="bodyMedium"
                                      fontWeight={movement?.destination ? '600' : '500'}
                                      color={
                                        sameEndpointConflict
                                          ? 'warningText'
                                          : movement?.destination
                                            ? 'textPrimary'
                                            : 'textMuted'
                                      }
                                      numberOfLines={1}
                                      style={styles.inlinePlaceValue}
                                    >
                                      {destText}
                                    </Text>
                                    {!fixedDropoffPlace ? (
                                      <CurvedChevronRight size={15} color={colors.textPrimary} />
                                    ) : null}
                                  </Pressable>
                                </View>

                                {sameEndpointConflict ? (
                                  <Text variant="caption" color="warningText">
                                    Pick-up and drop-off must differ
                                  </Text>
                                ) : null}
                              </View>
                            </React.Fragment>
                          );
                        })}
                      </View>
                    </View>
                  </>
                )}
              </ScrollView>

              <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 14) }]}>
                <Text
                  variant="caption"
                  color="textSecondary"
                  style={[styles.footerCaption, styles.tabularNums]}
                >
                  {placesReady
                    ? t('All trips ready')
                    : t('{ready} of {total} ready', {
                        ready: readyTripsCount,
                        total: selectedItems.length,
                      })}
                </Text>
                <Button
                  title="Review"
                  icon={CurvedArrowRight}
                  iconPosition="right"
                  disabled={!placesReady}
                  onPress={() => {
                    triggerHaptic('tap');
                    changeStep('review');
                  }}
                />
              </View>
            </AnimatedStepBody>
          ) : null}

          {step === 'review' ? (
            <AnimatedStepBody
              key="step-review"
              direction={stepDirRef.current}
              animateEnter={true}
              reducedMotion={reducedMotion}
              style={styles.stepBody}
            >
            <KeyboardAvoidingView
              style={styles.stepBody}
              behavior={Platform.OS === 'ios' ? 'padding' : undefined}
              keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + 56 : 0}
            >
              <ScrollView
                style={styles.listFlex}
                contentContainerStyle={styles.listContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
                <View style={styles.reviewHero}>
                  <WorkflowIcon size={20} color={colors.textPrimary} strokeWidth={2} />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text variant="headline" fontWeight="700" numberOfLines={1}>
                      {t(WORKFLOW_KIND_TITLE[kind])}
                    </Text>
                    <Text
                      variant="caption"
                      color="textSecondary"
                      numberOfLines={1}
                      style={styles.tabularNums}
                    >
                      {reviewSummaryText}
                    </Text>
                  </View>
                </View>

                <View style={styles.sectionBlock}>
                  <Text variant="label" color="textSecondary" style={styles.sectionEyebrow}>
                    {t('Movements ({count})', { count: selectedItems.length })}
                  </Text>
                  <View style={styles.groupedSurface}>
                    {selectedItems.map((item, index) => {
                      const movement = effectiveMovements[item.id];
                      return (
                        <React.Fragment key={item.id}>
                          {index > 0 ? <View style={styles.insetRowDivider} /> : null}
                          <View style={styles.reviewRow}>
                            <Text
                              variant="code"
                              fontWeight="700"
                              numberOfLines={1}
                              style={styles.tabularNums}
                            >
                              {item.barcode}
                            </Text>
                            <View style={styles.routeLine}>
                              <Text
                                variant="bodyMedium"
                                color="foregroundStrong"
                                numberOfLines={1}
                                style={{ flexShrink: 1 }}
                              >
                                {formatPlaceLabel(movement?.source?.name)}
                              </Text>
                              <ArrowRight size={14} color={colors.textMuted} />
                              <Text
                                variant="bodyMedium"
                                fontWeight="600"
                                color="foregroundStrong"
                                numberOfLines={1}
                                style={{ flexShrink: 1 }}
                              >
                                {formatPlaceLabel(movement?.destination?.name)}
                              </Text>
                            </View>
                          </View>
                        </React.Fragment>
                      );
                    })}
                  </View>
                </View>

                {schema.isPending ? (
                  <View style={styles.inputsCard}>
                    <View style={styles.queueNoteRow}>
                      <ActivityIndicator size="small" color={colors.textSecondary} />
                      <Text variant="caption" color="textSecondary" style={{ flex: 1 }}>
                        {t('Loading workflow requirements…')}
                      </Text>
                    </View>
                  </View>
                ) : schema.isError ? (
                  <View style={styles.errorBox}>
                    <CircleAlert size={16} color={colors.dangerText} />
                    <Text variant="caption" color="dangerText" style={{ flex: 1 }}>
                      {getUserErrorMessage(schema.error, 'Workflow input schema could not be loaded.')}
                    </Text>
                    <Button
                      title="Retry"
                      variant="secondary"
                      size="sm"
                      onPress={() => {
                        void schema.refetch();
                      }}
                    />
                  </View>
                ) : staffFields.length > 0 ? (
                  <View style={styles.inputsCard}>
                    {staffFields.map((field) => {
                      const setValue = (value: string) =>
                        setInputs((previous) => ({ ...previous, [field.key]: value }));
                      // A yes / no question is answered by choosing, never by typing "true".
                      if (field.dataType === 'BOOLEAN') {
                        return (
                          <View key={field.key} style={{ gap: 6 }}>
                            <Text variant="bodyMedium" fontWeight="600">
                              {field.label || field.key}
                              {field.required ? ' *' : ''}
                            </Text>
                            {field.description ? (
                              <Text variant="caption" color="textSecondary">
                                {field.description}
                              </Text>
                            ) : null}
                            <SegmentedControl
                              value={inputs[field.key] ?? ''}
                              onChange={setValue}
                              accessibilityLabel={field.label || field.key}
                              options={[
                                { label: t('Yes'), value: 'true' },
                                { label: t('No'), value: 'false' },
                              ]}
                            />
                          </View>
                        );
                      }
                      return (
                        <TextField
                          key={field.key}
                          label={`${field.label || field.key}${field.required ? ' *' : ''}`}
                          value={inputs[field.key] ?? ''}
                          onChangeText={setValue}
                          keyboardType={
                            field.dataType === 'INTEGER'
                              ? 'number-pad'
                              : field.dataType === 'DECIMAL'
                                ? 'decimal-pad'
                                : 'default'
                          }
                          placeholder={field.description ?? undefined}
                        />
                      );
                    })}
                  </View>
                ) : null}

                {canStartJobs ? (
                  <View style={styles.queueNoteRow}>
                    <Clock size={14} color={colors.textSecondary} style={styles.queueNoteIcon} />
                    <Text variant="caption" color="textSecondary" style={{ flex: 1 }}>
                      The first trip waits in the robot queue until the system gives it to a free robot.
                    </Text>
                  </View>
                ) : null}

                {error ? (
                  <View style={styles.errorBox}>
                    <CircleAlert size={16} color={colors.dangerText} />
                    <Text
                      variant="body"
                      color="dangerText"
                      accessibilityRole="alert"
                      style={{ flex: 1 }}
                    >
                      {error}
                    </Text>
                  </View>
                ) : null}
              </ScrollView>

              <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 14) }]}>
                <Button
                  title="Create Request"
                  fullWidth
                  loading={pending}
                  disabled={pending || !schema.isSuccess}
                  onPress={() => {
                    void submit();
                  }}
                />
              </View>
            </KeyboardAvoidingView>
            </AnimatedStepBody>
          ) : null}
        </>
      )}

      {workflowSheet ? (
        <WorkflowPickerSheet
          workflows={data.workflows}
          selectedWorkflowId={workflowId}
          readyCounts={readyCounts}
          onSelect={chooseWorkflow}
          onClose={() => {
            setWorkflowSheet(false);
            if (!workflowId) goBack();
          }}
        />
      ) : null}

      {pick ? (
        <PlacePickerSheet
          places={pickAllowedPlaces}
          suggested={pickSuggestedPlaces}
          end={pick.end}
          bulk={!pick.containerIds}
          targetCount={pick.containerIds ? pick.containerIds.length : null}
          selectedEndpointId={activePickEndpointId}
          map={data.map}
          onPick={applyPlace}
          onClose={() => setPick(null)}
        />
      ) : null}

      {gatePickerOpen ? (
        <PlacePickerSheet
          places={gates}
          suggested={gates}
          end="destination"
          bulk={true}
          selectedEndpointId={effectiveOutboundGate?.endpointId ?? null}
          map={data.map}
          onPick={(place) => {
            triggerHaptic('success');
            setOutboundGate(place);
            setGatePickerOpen(false);
          }}
          onClose={() => setGatePickerOpen(false)}
        />
      ) : null}

      <BarcodeScannerHUD
        visible={scanner}
        onClose={() => setScanner(false)}
        onScanResult={(code) => {
          void onScan(code);
        }}
      />
    </View>
  );
}

function PlaceButton({
  label,
  place,
  onPress,
}: {
  label: string;
  place: ComposerPlace | null;
  onPress: () => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const placeLabel = place ? formatPlaceLabel(place.name) : null;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${t(label)}: ${placeLabel ?? t('not chosen')}`}
      style={({ pressed }) => [
        styles.placeButton,
        pressed && styles.surfacePressed,
      ]}
    >
      <MapPin size={18} color={colors.textSecondary} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="caption" color="textSecondary">
          {label}
        </Text>
        <Text
          variant="bodyMedium"
          fontWeight="600"
          color={place ? 'textPrimary' : 'textMuted'}
        >
          {placeLabel ?? t('Select')}
        </Text>
      </View>
      <CurvedChevronRight size={18} color={colors.textPrimary} />
    </Pressable>
  );
}

function PlacePickerSheet({
  places,
  suggested,
  end,
  bulk,
  targetCount,
  selectedEndpointId,
  map,
  onPick,
  onClose,
}: {
  places: ComposerPlace[];
  suggested: ComposerPlace[];
  end: 'source' | 'destination';
  bulk: boolean;
  targetCount?: number | null;
  selectedEndpointId?: string | null;
  map: Parameters<typeof MapViewport>[0]['map'];
  onPick: (place: ComposerPlace) => void;
  onClose: () => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  useLanguage();
  const [mode, setMode] = useState<'list' | 'map'>('list');
  const [query, setQuery] = useState('');
  const [mapHint, setMapHint] = useState<string | null>(null);
  const renderPlaceSeparator = useCallback(
    () => <View style={styles.placeRowDivider} />,
    [styles.placeRowDivider],
  );
  const list = useMemo(() => searchPlaces(places.length ? places : suggested, query), [query, places, suggested]);
  const title =
    end === 'source'
      ? targetCount && targetCount > 1
        ? t('Pick-up Point ({count})', { count: targetCount })
        : bulk
          ? t('Pick-up Point (All)')
          : t('Pick-up Point')
      : targetCount && targetCount > 1
        ? t('Drop-off Point ({count})', { count: targetCount })
        : bulk
          ? t('Drop-off Point (All)')
          : t('Drop-off Point');

  return (
    <BottomSheet autoHeight={mode === 'list'} onClose={onClose} accessibilityLabel={title}>
      <View style={mode === 'list' ? styles.placeSheetAuto : styles.placeSheet}>
        <View style={styles.placeSheetHeader}>
          <Text variant="title" numberOfLines={1} style={{ flex: 1 }}>
            {title}
          </Text>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onClose();
            }}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
            style={({ pressed }) => [styles.sheetCloseBtn, pressed && styles.sheetCloseBtnPressed]}
          >
            <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
          </Pressable>
        </View>
        <View style={styles.placeSheetControls}>
          <SegmentedControl
            value={mode}
            onChange={(next) => {
              triggerHaptic('tap');
              setMode(next);
            }}
            accessibilityLabel="Place picker mode"
            options={[
              { label: 'List', value: 'list' },
              { label: 'Map', value: 'map' },
            ]}
          />
        </View>

        {mode === 'list' ? (
          <View style={styles.placeListModeAuto}>
            <View style={styles.placeSheetControls}>
              <TextField
                value={query}
                onChangeText={setQuery}
                placeholder="Search shelf or station"
                fieldStyle={styles.placeSearchField}
                inputStyle={styles.placeSearchInput}
                leftIcon={<Search size={16} color={colors.textMuted} />}
                showClearButton
                autoCorrect={false}
              />
            </View>

            <View style={styles.placeListDivider} />

            <FlatList
              data={list}
              keyExtractor={(place) => place.key}
              style={styles.placeListAuto}
              contentContainerStyle={styles.placeListContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              ItemSeparatorComponent={renderPlaceSeparator}
              ListEmptyComponent={<EmptyState compact title="No Place Found" />}
              renderItem={({ item: place }) => {
                const isSelected = Boolean(
                  selectedEndpointId && place.endpointId === selectedEndpointId,
                );
                return (
                  <Pressable
                    onPress={() => {
                      triggerHaptic('tap');
                      onPick(place);
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    style={({ pressed }) => [
                      styles.placeOption,
                      isSelected && styles.placeOptionSelected,
                      pressed && !isSelected && styles.surfacePressed,
                    ]}
                  >
                    {place.kind === 'location' ? (
                      <Box
                        size={18}
                        color={isSelected ? colors.textPrimary : colors.textSecondary}
                        strokeWidth={1.9}
                      />
                    ) : (
                      <MapPin
                        size={18}
                        color={isSelected ? colors.textPrimary : colors.textSecondary}
                        strokeWidth={1.9}
                      />
                    )}
                    <Text
                      variant="bodyMedium"
                      fontWeight="600"
                      color="textPrimary"
                      numberOfLines={1}
                      style={{ flex: 1 }}
                    >
                      {formatPlaceLabel(place.name)}
                    </Text>
                    <Text variant="caption" color="textSecondary">
                      {place.kind === 'location' ? t('Shelf') : t('Station')}
                    </Text>
                    {isSelected ? (
                      <Check size={17} color={colors.textPrimary} strokeWidth={2.3} />
                    ) : null}
                  </Pressable>
                );
              }}
            />
          </View>
        ) : (
          <View style={styles.mapPick}>
            <Text variant="caption" color="textSecondary">
              Tap a location on the map
            </Text>
            <View style={styles.mapFrame}>
              <MapViewport
                map={map}
                robots={[]}
                selectedRobot=""
                onSelectRobot={() => {}}
                showHeader={false}
                fullBleed={true}
                compact={true}
                onPickEndpoint={(endpoint) => {
                  const place = placeForEndpoint(places, endpoint.id);
                  if (place) {
                    setMapHint(null);
                    onPick(place);
                  } else {
                    triggerHaptic('warning');
                    setMapHint(
                      t('{place} cannot be selected for this step.', {
                        place: formatPlaceLabel(endpoint.name || endpoint.code, endpoint.code),
                      }),
                    );
                  }
                }}
              />
            </View>
            <View style={styles.mapHintRow}>
              <MapIcon size={14} color={mapHint ? colors.warningText : colors.textMuted} />
              <Text variant="caption" color={mapHint ? 'warningText' : 'textMuted'} style={{ flex: 1 }}>
                {mapHint ?? t('Only allowed stations and shelves for this step can be tapped.')}
              </Text>
            </View>
          </View>
        )}
      </View>
    </BottomSheet>
  );
}

function ReceiptView({
  receipt,
  language,
  canRetryQueue = false,
  onRetryQueue,
  onOpenJob,
  onOpenRequest,
  onDone,
}: {
  receipt: {
    created: CreateTransportRequestResponse;
    queued: QueueTransportRequestResponse | null;
    queueError: string | null;
    started: JobStartResult[];
    summary: ReceiptSummary;
  };
  language: 'en' | 'vi';
  canRetryQueue?: boolean;
  onRetryQueue?: () => Promise<void>;
  onOpenJob: (jobId: string) => void;
  onOpenRequest: () => void;
  onDone: () => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const insets = useSafeAreaInsets();
  const [retryingQueue, setRetryingQueue] = useState(false);
  const [retryQueueError, setRetryQueueError] = useState<string | null>(null);

  const badgeScale = useSharedValue(reducedMotion ? 1 : 0.78);
  const haloScale = useSharedValue(0.7);
  const haloOpacity = useSharedValue(reducedMotion ? 0 : 0.5);

  useEffect(() => {
    if (reducedMotion) {
      badgeScale.value = 1;
      haloOpacity.value = 0;
      return;
    }
    badgeScale.value = withSpring(1, SPRING_POP);
    haloScale.value = withTiming(1.75, { duration: 650, easing: EASE_OUT });
    haloOpacity.value = withTiming(0, { duration: 650, easing: EASE_OUT });
  }, [reducedMotion, badgeScale, haloScale, haloOpacity]);

  const badgeAnimStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: badgeScale.value }] }),
    Platform.OS === 'web' ? [badgeScale] : undefined,
  );
  const haloAnimStyle = useAnimatedStyle(
    () => ({
      opacity: haloOpacity.value,
      transform: [{ scale: haloScale.value }],
    }),
    Platform.OS === 'web' ? [haloOpacity, haloScale] : undefined,
  );
  const jobs = receipt.queued?.jobs ?? [];
  const startedCleanCount = receipt.started.filter((item) => !item.error).length;
  const sentToRobotQueue = receipt.started.length > 0 && !receipt.started.some((item) => Boolean(item.error));
  const anyStartDeferred = receipt.started.some((item) => Boolean(item.error));
  const firstRunningRobot = receipt.started.find((item) => !item.error)?.robot ?? null;
  const dispatched = Boolean(receipt.queued) && jobs.length > 0 && sentToRobotQueue;

  const headline = firstRunningRobot
    ? t('Request Dispatched')
    : receipt.queued
      ? t('Request Queued')
      : t('Request Submitted');

  const firstStartError = receipt.started.find((item) => Boolean(item.error))?.error ?? null;
  const statusSubtitle = !receipt.queued
    ? receipt.queueError || t('Submitted — not queued yet.')
    : firstRunningRobot && jobs.length === 1
      ? t('Running on {robot}', { robot: firstRunningRobot })
      : anyStartDeferred && startedCleanCount === 0
        ? firstStartError || t('Waiting for a free robot')
        : sentToRobotQueue && jobs.length === 1
          ? t('Waiting for a free robot')
          : jobs.length === 1
            ? t('1 job queued')
            : t('{count} jobs queued', { count: jobs.length });

  const submittedTime = formatDispatchTimestamp(receipt.created.submittedAt, new Date(), language);

  return (
    <View style={styles.stepBody}>
      <ScrollView
        style={styles.listFlex}
        contentContainerStyle={styles.receiptContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Editorial open header directly on canvas */}
        <StaggeredReceiptBlock delayMs={0} reducedMotion={reducedMotion} style={styles.receiptEditorialHeader}>
          <View style={styles.receiptBadgeSlot}>
            <Animated.View
              pointerEvents="none"
              style={[
                styles.receiptHaloRing,
                {
                  borderColor: dispatched
                    ? colors.success
                    : receipt.queued
                      ? colors.textPrimary
                      : colors.warning,
                },
                haloAnimStyle,
              ]}
            />
            <Animated.View
              style={[
                styles.receiptStatusBadge,
                dispatched
                  ? styles.receiptBadgeSuccess
                  : receipt.queued
                    ? styles.receiptBadgeNeutral
                    : styles.receiptBadgeWarning,
                badgeAnimStyle,
              ]}
            >
              {dispatched ? (
                <CheckCircle2 size={22} color={colors.successText} strokeWidth={2.2} />
              ) : receipt.queued ? (
                <Clock size={22} color={colors.textPrimary} strokeWidth={2} />
              ) : (
                <CircleAlert size={22} color={colors.warningText} strokeWidth={2} />
              )}
            </Animated.View>
          </View>
          <Text variant="caption" color="textMuted" style={styles.receiptEyebrow}>
            {headline}
          </Text>
          <Text display="bold" style={[styles.receiptCodeDisplay, styles.tabularNums]}>
            {receipt.created.requestCode}
          </Text>
          <Text variant="body" color="textSecondary" textAlign="center">
            {retryQueueError || statusSubtitle}
          </Text>
          {canRetryQueue && onRetryQueue ? (
            <Button
              title="Retry Queue"
              variant="secondary"
              size="sm"
              loading={retryingQueue}
              disabled={retryingQueue}
              onPress={() => {
                setRetryingQueue(true);
                setRetryQueueError(null);
                void onRetryQueue()
                  .catch((failure) => {
                    setRetryQueueError(getUserErrorMessage(failure, 'The request could not be queued.'));
                  })
                  .finally(() => {
                    setRetryingQueue(false);
                  });
              }}
            />
          ) : null}
        </StaggeredReceiptBlock>

        {/* Card 1: Electronic Dispatch Receipt Slip */}
        <StaggeredReceiptBlock delayMs={50} reducedMotion={reducedMotion} style={styles.groupedSurface}>
          <View
            style={[
              styles.receiptSlipAccentBar,
              {
                backgroundColor: dispatched
                  ? colors.success
                  : receipt.queued
                    ? colors.primary
                    : colors.warning,
              },
            ]}
          />
          <View style={styles.receiptSlipHeader}>
            <Text variant="caption" color="textMuted" style={styles.receiptSlipEyebrow}>
              Dispatch Receipt
            </Text>
            <Text variant="code" fontWeight="700" color="textPrimary" style={styles.tabularNums}>
              {receipt.created.requestCode}
            </Text>
          </View>
          <ReceiptSeam />
          <View style={styles.slipRow}>
            <Text variant="caption" color="textSecondary" style={styles.slipLabel}>
              Type
            </Text>
            <Text variant="bodyMedium" fontWeight="600" numberOfLines={1} style={styles.slipValue}>
              {receipt.summary.workflowLabel}
            </Text>
          </View>
          <View style={styles.insetRowDivider} />
          <View style={styles.slipRow}>
            <Text variant="caption" color="textSecondary" style={styles.slipLabel}>
              Cargo
            </Text>
            <Text
              variant="bodyMedium"
              fontWeight="600"
              numberOfLines={1}
              style={[styles.slipValue, styles.tabularNums]}
            >
              {receipt.summary.cargoLabel}
            </Text>
          </View>
          <View style={styles.insetRowDivider} />
          <View style={styles.slipRow}>
            <Text variant="caption" color="textSecondary" style={styles.slipLabel}>
              Route
            </Text>
            <Text variant="bodyMedium" fontWeight="600" numberOfLines={1} style={styles.slipValue}>
              {receipt.summary.routeLabel}
            </Text>
          </View>
          {submittedTime ? (
            <>
              <View style={styles.insetRowDivider} />
              <View style={styles.slipRow}>
                <Text variant="caption" color="textSecondary" style={styles.slipLabel}>
                  Submitted
                </Text>
                <Text
                  variant="bodyMedium"
                  fontWeight="500"
                  color="textSecondary"
                  numberOfLines={1}
                  style={[styles.slipValue, styles.tabularNums]}
                >
                  {submittedTime}
                </Text>
              </View>
            </>
          ) : null}
        </StaggeredReceiptBlock>

        {/* Card 2: Generated Jobs */}
        {jobs.length > 0 ? (
          <StaggeredReceiptBlock delayMs={100} reducedMotion={reducedMotion} style={styles.sectionBlock}>
            <View style={styles.receiptSectionHeader}>
              <Text variant="label" color="textMuted" style={styles.receiptSectionTitle}>
                {jobs.length > 1 ? 'Jobs' : 'Job'}
              </Text>
              {jobs.length > 1 ? (
                <View style={styles.receiptCountPill}>
                  <Text mono color="textSecondary" style={styles.receiptCountText}>
                    {jobs.length}
                  </Text>
                </View>
              ) : null}
            </View>
            <View style={styles.groupedSurface}>
              {jobs.map((job, index) => {
                const start = receipt.started.find((item) => item.jobId === job.jobId);
                const isRunning = Boolean(start?.robot && !start.error);
                const isStartFailed = Boolean(start?.error);
                const isQueued = Boolean(start && !start.error);
                const statusLabel = isRunning
                  ? 'Running'
                  : isStartFailed
                    ? 'Start Deferred'
                    : isQueued
                      ? 'Queued'
                      : 'Planned';
                const statusTone = isRunning ? 'info' : isStartFailed ? 'warning' : 'neutral';
                const jobSubtitle = start?.robot && !start.error
                  ? t('Running on {robot}', { robot: start.robot })
                  : start?.error
                    ? t('Start Deferred')
                    : isQueued
                      ? t('Waiting for a free robot')
                      : t('Planned');

                return (
                  <React.Fragment key={job.jobId}>
                    {index > 0 ? <View style={styles.insetRowDivider} /> : null}
                    <Pressable
                      onPress={() => {
                        triggerHaptic('tap');
                        onOpenJob(job.jobId);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`${job.jobNo}, ${jobSubtitle}`}
                      style={({ pressed }) => [
                        styles.receiptJobRow,
                        pressed && styles.surfacePressed,
                      ]}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text
                          variant="code"
                          fontWeight="700"
                          numberOfLines={1}
                          style={styles.tabularNums}
                        >
                          {job.jobNo}
                        </Text>
                        <Text variant="caption" color="textSecondary" numberOfLines={1}>
                          {jobSubtitle}
                        </Text>
                        {start?.error ? (
                          <Text variant="caption" color="warningText" numberOfLines={2}>
                            {start.error}
                          </Text>
                        ) : null}
                      </View>
                      <StatusPill
                        status={isRunning ? 'RUNNING' : 'QUEUED'}
                        label={statusLabel}
                        tone={statusTone}
                        size="sm"
                      />
                      <CurvedChevronRight size={17} color={colors.textPrimary} />
                    </Pressable>
                  </React.Fragment>
                );
              })}
            </View>
          </StaggeredReceiptBlock>
        ) : null}
      </ScrollView>

      <View
        style={[
          styles.receiptFooter,
          { paddingBottom: Math.max(insets.bottom, 14) },
        ]}
      >
        <View style={styles.bulkBtnSlot}>
          <Button
            title="View Request"
            variant="secondary"
            fullWidth
            onPress={onOpenRequest}
          />
        </View>
        <View style={styles.bulkBtnSlot}>
          <Button title="Done" variant="primary" fullWidth onPress={onDone} />
        </View>
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
    },
    stepBody: {
      flex: 1,
    },
    listFlex: {
      flex: 1,
    },
    listContent: {
      padding: 16,
      gap: 14,
    },
    listEmptyGrow: {
      flexGrow: 1,
    },
    emptyWrap: {
      flex: 1,
      justifyContent: 'center',
    },
    surfacePressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    textActionPressed: {
      opacity: 0.65,
    },
    tabularNums: {
      fontVariant: ['tabular-nums'],
    },
    progressTrack: {
      flexDirection: 'row',
      gap: 3,
      height: 3,
      backgroundColor: colors.surface,
    },
    progressSegment: {
      flex: 1,
      height: 3,
      backgroundColor: colors.surfaceMuted,
      overflow: 'hidden',
    },
    progressSegmentFill: {
      width: '100%',
      height: '100%',
      backgroundColor: colors.textPrimary,
    },
    stepLabelsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
      paddingHorizontal: 14,
      paddingVertical: 7,
      gap: 4,
    },
    stepLabelItem: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      minWidth: 0,
    },
    stepLabelNum: {
      fontSize: 10.5,
      lineHeight: 13,
      fontWeight: '700',
    },
    stepLabelText: {
      fontSize: 10.5,
      lineHeight: 13,
      fontWeight: '600',
      letterSpacing: 0.65,
      textTransform: 'uppercase',
      flexShrink: 1,
    },
    stepLabelTextActive: {
      fontWeight: '700',
    },
    toolbar: {
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 4,
      gap: 10,
    },
    workflowSwitcher: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 46,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: radii.md,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    workflowSwitcherIconWell: {
      width: 30,
      height: 30,
      borderRadius: 9,
      borderWidth: StyleSheet.hairlineWidth,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    workflowSwitcherTitle: {
      flex: 1,
      fontWeight: '600',
    },
    searchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    searchField: {
      flex: 1,
    },
    scanButton: {
      width: 48,
      height: 48,
      borderRadius: radii.control,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    scanButtonPressed: {
      backgroundColor: colors.surfaceSubtle,
      transform: [{ scale: 0.97 }],
    },
    noticeBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: radii.md,
      borderWidth: 1,
    },
    noticeSuccess: {
      backgroundColor: colors.successBg,
      borderColor: colors.successBorder,
    },
    noticeWarning: {
      backgroundColor: colors.warningBg,
      borderColor: colors.warningBorder,
    },
    noticeText: {
      flex: 1,
    },
    groupedSurface: {
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    accordionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 52,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    accordionTitle: {
      flex: 1,
    },
    countBadgeActive: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: radii.pill,
      backgroundColor: colors.darkAction,
    },
    groupUtilityRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      minHeight: 40,
      paddingHorizontal: 16,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.rowSeparator,
      backgroundColor: colors.surfaceSubtle,
    },
    groupUtilityBtn: {
      minHeight: 36,
      justifyContent: 'center',
      paddingHorizontal: 4,
    },
    containerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 52,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    containerRowOn: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : colors.surfaceSubtle,
    },
    containerFullDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
    },
    containerDividerWrap: {
      backgroundColor: colors.surface,
    },
    containerDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 46,
    },
    check: {
      width: 22,
      height: 22,
      borderRadius: 6,
      borderWidth: 1.8,
      borderColor: colors.borderStrong,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surface,
    },
    checkOn: {
      backgroundColor: colors.darkAction,
      borderColor: colors.darkAction,
    },
    containerInfo: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    placeRightLabel: {
      flexShrink: 0,
      maxWidth: 112,
    },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      paddingHorizontal: 16,
      paddingTop: 12,
      backgroundColor: colors.surface,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    footerCaption: {
      flex: 1,
    },
    sectionBlock: {
      gap: 8,
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 36,
      paddingHorizontal: 4,
    },
    sectionEyebrowNoPad: {
      fontWeight: '600',
    },
    headerActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
    },
    headerActionButton: {
      minHeight: 36,
      justifyContent: 'center',
      paddingHorizontal: 4,
    },
    sectionEyebrow: {
      paddingLeft: 4,
      fontWeight: '600',
    },
    staticGateCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    bulkActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 52,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    bulkActionRowDisabled: {
      opacity: 0.48,
    },
    bulkActionLabel: {
      flexShrink: 0,
    },
    bulkActionValue: {
      flex: 1,
      minWidth: 0,
      textAlign: 'right',
    },
    bulkDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 44,
    },
    insetRowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 16,
    },
    selectRowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 48,
    },
    tripRow: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      gap: 6,
    },
    tripSelectRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    tripRowBody: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    tripTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    tripProductText: {
      flex: 1,
    },
    tripRouteRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    inlineNodesBox: {
      marginTop: 2,
      borderRadius: radii.md,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    inlineNodeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: 44,
      paddingHorizontal: 12,
    },
    inlineNodePressed: {
      backgroundColor: colors.surfaceMuted,
    },
    inlineNodeDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 12,
    },
    inlineRole: {
      width: 56,
    },
    inlinePlaceValue: {
      flex: 1,
      textAlign: 'right',
    },
    bulkBtnSlot: {
      flex: 1,
    },
    placeButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 56,
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    reviewHero: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      padding: 16,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    reviewRow: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      gap: 4,
    },
    routeLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    inputsCard: {
      padding: 16,
      gap: 14,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    queueNoteRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      paddingHorizontal: 4,
    },
    queueNoteIcon: {
      marginTop: 2,
    },
    errorBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      padding: 12,
      borderRadius: radii.md,
      backgroundColor: colors.dangerBg,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
    },
    warningBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      padding: 12,
      borderRadius: radii.md,
      backgroundColor: colors.warningBg,
      borderWidth: 1,
      borderColor: colors.warningBorder,
    },
    placeSheet: {
      flex: 1,
      minHeight: 0,
      gap: 10,
    },
    placeSheetAuto: {
      flexShrink: 1,
      gap: 10,
    },
    placeSheetHeader: {
      paddingHorizontal: 20,
      paddingTop: 2,
      paddingBottom: 2,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    sheetCloseBtn: {
      width: 32,
      height: 32,
      borderRadius: radii.full,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sheetCloseBtnPressed: {
      opacity: 0.72,
      transform: [{ scale: 0.94 }],
    },
    placeSheetControls: {
      paddingHorizontal: 20,
      gap: 10,
    },
    placeSearchField: {
      minHeight: 42,
      backgroundColor: colors.surfaceSubtle,
      borderColor: 'transparent',
      borderRadius: radii.md,
      borderCurve: 'continuous',
    },
    placeSearchInput: {
      paddingVertical: 8,
    },
    placeListModeAuto: {
      flexShrink: 1,
      gap: 10,
    },
    placeListDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
    },
    placeListAuto: {
      flexGrow: 0,
      flexShrink: 1,
    },
    placeListContent: {
      paddingBottom: 12,
      minHeight: 168,
    },
    placeOption: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 54,
      paddingHorizontal: 20,
      paddingVertical: 11,
      backgroundColor: colors.surface,
    },
    placeRowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 50,
    },
    placeOptionSelected: {
      backgroundColor: colors.surfaceSubtle,
    },
    mapPick: {
      flex: 1,
      paddingHorizontal: 20,
      paddingBottom: 6,
      gap: 8,
    },
    mapFrame: {
      flex: 1,
      borderRadius: radii.lg,
      overflow: 'hidden',
    },
    mapHintRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    receiptContent: {
      padding: 16,
      gap: 16,
    },
    receiptEditorialHeader: {
      alignItems: 'center',
      paddingTop: 10,
      paddingBottom: 6,
      gap: 6,
    },
    receiptBadgeSlot: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 4,
      position: 'relative',
    },
    receiptHaloRing: {
      position: 'absolute',
      width: 44,
      height: 44,
      borderRadius: 22,
      borderWidth: 1.5,
    },
    receiptStatusBadge: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: 'center',
      justifyContent: 'center',
    },
    receiptBadgeSuccess: {
      backgroundColor: colors.successBg,
    },
    receiptBadgeNeutral: {
      backgroundColor: colors.surfaceMuted,
    },
    receiptBadgeWarning: {
      backgroundColor: colors.warningBg,
    },
    receiptEyebrow: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.9,
      textTransform: 'uppercase',
    },
    receiptCodeDisplay: {
      fontSize: 26,
      lineHeight: 32,
      letterSpacing: -0.6,
      color: colors.textPrimary,
    },
    receiptSectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingLeft: 4,
    },
    receiptSectionTitle: {
      fontSize: 11.5,
      lineHeight: 16,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    receiptCountPill: {
      minWidth: 22,
      height: 20,
      paddingHorizontal: 6,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    receiptCountText: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    receiptSlipAccentBar: {
      height: 3,
      width: '100%',
    },
    receiptSlipHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 6,
      gap: 10,
    },
    receiptSlipEyebrow: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    slipRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      minHeight: 46,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    slipLabel: {
      flexShrink: 0,
    },
    slipValue: {
      flex: 1,
      textAlign: 'right',
    },
    receiptJobRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 56,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    receiptFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 16,
      paddingTop: 12,
      backgroundColor: colors.surface,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    skeletonScreen: {
      padding: 16,
      gap: 14,
    },
    skeletonSearchBar: {
      height: 48,
      borderRadius: radii.control,
      backgroundColor: colors.surfaceMuted,
    },
    skeletonContainerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 14,
    },
    skeletonCheck: {
      width: 22,
      height: 22,
      borderRadius: 6,
      backgroundColor: colors.surfaceMuted,
    },
    skeletonTextCol: {
      flex: 1,
      gap: 6,
    },
    skeletonBar: {
      borderRadius: radii.sm,
      backgroundColor: colors.surfaceMuted,
    },
    skeletonCode: {
      width: 120,
      height: 14,
    },
    skeletonMeta: {
      width: '62%',
      height: 12,
    },
  });
