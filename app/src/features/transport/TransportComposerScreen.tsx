import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowRight,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  List,
  Map as MapIcon,
  MapPin,
  Route,
  ScanLine,
  Search,
  X,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import {
  Button,
  EmptyState,
  SegmentedControl,
  StatusPill,
  Text,
  TextField,
  ToggleSwitch,
} from '../../shared/ui';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { typography } from '../../shared/theme/typography';
import {
  getContainerByBarcode,
  getMapVersionDetail,
  getOperatingContext,
  getTransportRequest,
  getWorkflowRequestInputSchema,
  listContainers,
  listPublishedWorkflows,
  listStorageLocations,
  listTransportRequests,
  type ContainerListItem,
  type CreateTransportRequestResponse,
  type QueueTransportRequestResponse,
} from '../../shared/api';
import { getUserErrorMessage } from '../../shared/api/client';
import { MapViewport } from '../../shared/maps/MapViewport';
import { PERMISSIONS, sessionCan } from '../../shared/auth/permissions';
import { t } from '../../shared/i18n';
import { triggerHaptic } from '../../shared/utils/haptics';
import { formatPlaceLabel, formatWorkflowDisplayName, parseStaffInputs } from './dispatchData';
import { submitDispatch } from './dispatchSubmission';
import { startQueuedJobs, type JobStartResult } from './startQueuedJobs';
import { activeContainerIds } from './transportDraft';
import {
  allowedPlaces,
  buildDetails,
  composerPlaces,
  countEligibleByWorkflow,
  defaultDestination,
  defaultSource,
  groupContainers,
  inboundGates,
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
} from './WorkflowPickerSheet';

type Step = 'containers' | 'places' | 'review';
type PickTarget = { end: 'source' | 'destination'; containerId: string | null } | null;
type NoticeBanner = { text: string; tone: 'success' | 'warning' } | null;

const KIND_HINT: Record<WorkflowKind, string> = {
  INBOUND: 'Containers on a confirmed receiving voucher that are not on a shelf yet.',
  OUTBOUND: 'Containers of a confirmed shipping voucher, still on their shelves.',
  INTERNAL: 'Containers that are on a shelf now.',
  OTHER: 'Containers ready for transport.',
};

async function loadComposer(repeatId: string, barcodes: string[]) {
  const [workflows, previous] = await Promise.all([
    listPublishedWorkflows(),
    repeatId ? getTransportRequest(repeatId) : Promise.resolve(null),
  ]);
  const operating = await getOperatingContext(previous?.warehouseId);
  const [containers, locations, map, requests] = await Promise.all([
    listContainers({ warehouseId: operating.warehouse.id, eligibleOnly: false, take: 500 }),
    listStorageLocations({ warehouseId: operating.warehouse.id, activeOnly: true }),
    getMapVersionDetail(operating.map.id),
    listTransportRequests({ take: 200 }),
  ]);
  const missing = barcodes.filter((code) => !containers.items.some((item) => item.barcode === code));
  const extra = (await Promise.allSettled(missing.map((code) => getContainerByBarcode(code))))
    .flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  return {
    ...operating,
    map,
    previous,
    workflows: workflows.items,
    containers: [...containers.items, ...extra],
    locations: locations.items,
    held: activeContainerIds(requests.items),
  };
}

export function TransportComposerScreen() {
  const { styles, colors, isDark } = useThemedStyles(createStyles);
  const { replace, goBack, params } = useNavigation();
  const { session } = useAuth();
  const insets = useSafeAreaInsets();
  const repeatId = typeof params?.repeatRequestId === 'string' ? params.repeatRequestId : '';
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
  const context = useQuery({
    queryKey: ['composer-context', session?.id, repeatId, routeKey],
    queryFn: () => loadComposer(repeatId, routeBarcodes),
    retry: false,
    staleTime: 0,
  });
  const prefilled = useRef('');
  const data = context.data;
  const [workflowId, setWorkflowId] = useState('');
  const [workflowSheet, setWorkflowSheet] = useState(false);
  const [step, setStep] = useState<Step>('containers');
  const [selected, setSelected] = useState<string[]>([]);
  const [movements, setMovements] = useState<Record<string, Movement>>({});
  const [query, setQuery] = useState('');
  const [scanner, setScanner] = useState(false);
  const [pick, setPick] = useState<PickTarget>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [startNow, setStartNow] = useState(true);
  const [pending, setPending] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<NoticeBanner>(null);
  const [receipt, setReceipt] = useState<{
    created: CreateTransportRequestResponse;
    queued: QueueTransportRequestResponse | null;
    queueError: string | null;
    started: JobStartResult[];
  } | null>(null);
  const [extra, setExtra] = useState<ContainerListItem[]>([]);
  const [outboundGate, setOutboundGate] = useState<ComposerPlace | null>(null);
  const [gatePickerOpen, setGatePickerOpen] = useState(false);
  const lock = useRef(false);
  const canStartJobs = sessionCan(session, PERMISSIONS.jobOperate);

  const workflow = data?.workflows.find((item) => item.id === workflowId);
  const kind = workflowKindOf(workflow?.code);
  const schema = useQuery({
    queryKey: ['workflow-input-schema', workflowId],
    queryFn: () => getWorkflowRequestInputSchema(workflowId),
    enabled: !!workflowId,
  });
  const staffFields = schema.data?.workflowInputs ?? [];
  const places = useMemo(
    () =>
      data
        ? composerPlaces({ endpoints: data.map.endpoints, locations: data.locations, mapId: data.map.id })
        : [],
    [data],
  );
  const gates = useMemo(() => outboundGates(places), [places]);
  const allowedSourceCount = useMemo(
    () => allowedPlaces(kind, 'source', places).length,
    [kind, places],
  );
  const effectiveOutboundGate = useMemo(
    () =>
      outboundGate && gates.some((gate) => gate.endpointId === outboundGate.endpointId)
        ? outboundGate
        : gates.length === 1
          ? gates[0]
          : null,
    [outboundGate, gates],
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
    () => groupContainers(visible, kind, locationName),
    [visible, kind, places],
  );
  const selectedItems = selected
    .map((id) => byId.get(id))
    .filter((item): item is ContainerListItem => !!item);

  // Workflow from the route ("workflow" param: id, code, or kind), repeated request, or the only one published.
  useEffect(() => {
    if (!data || workflowId) return;
    const wanted = String(data.previous?.workflowId || params?.workflow || '').toLowerCase();
    const match =
      data.workflows.find(
        (item) => item.id.toLowerCase() === wanted || item.code.toLowerCase() === wanted,
      ) ??
      data.workflows.find((item) => wanted && workflowKindOf(item.code) === workflowKindOf(wanted)) ??
      (wanted === 'inbound' || wanted === 'outbound' || wanted === 'reallocation' || wanted === 'internal'
        ? data.workflows.find(
            (item) =>
              workflowKindOf(item.code) === (wanted === 'reallocation' ? 'INTERNAL' : wanted.toUpperCase()),
          )
        : undefined) ??
      (data.workflows.length === 1 ? data.workflows[0] : undefined);

    if (match) {
      setWorkflowId(match.id);
    } else {
      setWorkflowSheet(true);
    }

    if (data.previous) {
      const initialPlaces = composerPlaces({
        endpoints: data.map.endpoints,
        locations: data.locations,
        mapId: data.map.id,
      });
      const initialKind = match ? workflowKindOf(match.code) : 'OTHER';
      if (initialKind === 'OUTBOUND') {
        const previousGateId = data.previous.details[0]?.destinationEndpointId;
        const previousGate = previousGateId
          ? outboundGates(initialPlaces).find((gate) => gate.endpointId === previousGateId) ?? null
          : null;
        if (previousGate) setOutboundGate(previousGate);
      }
      setSelected(data.previous.details.map((line) => line.containerId));
      setMovements(
        Object.fromEntries(
          data.previous.details.map((line) => [
            line.containerId,
            {
              source: placeForEndpoint(initialPlaces, line.sourceEndpointId),
              destination: placeForEndpoint(initialPlaces, line.destinationEndpointId),
            },
          ]),
        ),
      );
    }
  }, [data, workflowId, params?.workflow]);

  useEffect(() => {
    if (!data || !workflow || !routeBarcodes.length || prefilled.current === `${routeKey}:${workflow.id}`) {
      return;
    }
    prefilled.current = `${routeKey}:${workflow.id}`;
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
      setStep('containers');
    }
    setWorkflowId(id);
    setWorkflowSheet(false);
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
        item = await getContainerByBarcode(value);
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
    setStep('places');
  };

  const applyPlace = (place: ComposerPlace) => {
    if (!pick) return;
    triggerHaptic('success');
    setMovements((previous) => {
      const next = { ...previous };
      for (const item of selectedItems) {
        if (pick.containerId && pick.containerId !== item.id) continue;
        next[item.id] = {
          ...(next[item.id] ?? { source: null, destination: null }),
          [pick.end]: place,
        };
      }
      return next;
    });
    setPick(null);
  };

  const effectiveMovements = useMemo(() => {
    if (kind !== 'OUTBOUND') return movements;
    return Object.fromEntries(
      selectedItems.map((item) => [
        item.id,
        { source: defaultSource(item, 'OUTBOUND', places), destination: effectiveOutboundGate },
      ]),
    );
  }, [kind, movements, selectedItems, places, effectiveOutboundGate]);

  const problems = selectedItems.map((item) =>
    kind === 'OUTBOUND'
      ? outboundMovementProblem(effectiveMovements[item.id], gates.length > 0)
      : movementProblem(movements[item.id]),
  );
  const placesReady = selectedItems.length > 0 && problems.every((problem) => !problem);

  const back = () => {
    if (receipt) {
      goBack();
      return;
    }
    if (step === 'review') setStep('places');
    else if (step === 'places') setStep('containers');
    else goBack();
  };

  const submit = async () => {
    if (lock.current || !data || !workflow) return;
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
        true,
      );
      const started =
        startNow && canStartJobs && result.queued
          ? await startQueuedJobs(result.queued.jobs)
          : [];
      triggerHaptic('success');
      setReceipt({ ...result, started });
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
        ? 'Pick-up & Delivery'
        : 'Review Request';
  const stepIndex = step === 'containers' ? 0 : step === 'places' ? 1 : 2;
  const onAccentInk = isDark ? colors.textPrimary : colors.textInverse;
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

  if (!data) {
    return (
      <View style={styles.screen}>
        <SubScreenHeader title="New Transport Request" onBack={goBack} />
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
          <View style={styles.skeletonScreen}>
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
          </View>
        )}
      </View>
    );
  }

  const showSourceBulk = !(
    kind === 'INBOUND' &&
    inboundGates(places).length <= 1 &&
    selectedItems.every((item) => Boolean(effectiveMovements[item.id]?.source))
  );

  const activePickEndpointId = pick
    ? pick.containerId
      ? effectiveMovements[pick.containerId]?.[pick.end]?.endpointId ?? null
      : null
    : null;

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
  const reviewCountLabel =
    selectedItems.length === 1
      ? t('1 Container')
      : t('{count} Containers', { count: selectedItems.length });
  const reviewSummaryText =
    uniqueSources.length === 1 && uniqueDestinations.length === 1
      ? `${reviewCountLabel} · ${uniqueSources[0]} → ${uniqueDestinations[0]}`
      : reviewCountLabel;

  return (
    <View style={styles.screen}>
      <SubScreenHeader label={headerEyebrow} title={title} onBack={back} />

      {receipt ? (
        <ReceiptView
          receipt={receipt}
          onOpenJob={(jobId) => replace('job_detail', { jobId })}
          onOpenRequest={() => replace('transport_detail', { requestId: receipt.created.id })}
          onDone={goBack}
        />
      ) : (
        <>
          {/* Flush 3-segment progress bar beneath the header */}
          <View style={styles.progressTrack}>
            {[0, 1, 2].map((index) => (
              <View
                key={index}
                style={[
                  styles.progressSegment,
                  index <= stepIndex && styles.progressSegmentActive,
                ]}
              />
            ))}
          </View>

          {step === 'containers' ? (
            <View style={styles.stepBody}>
              <View style={styles.toolbar}>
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
                  <WorkflowIcon size={18} color={colors.primaryText} strokeWidth={2} />
                  <Text
                    variant="bodyMedium"
                    color={colors.textPrimary}
                    numberOfLines={1}
                    style={styles.workflowSwitcherTitle}
                  >
                    {workflow ? t(WORKFLOW_KIND_TITLE[kind]) : t('Choose what to do')}
                  </Text>
                  <ChevronDown size={16} color={colors.textMuted} />
                </Pressable>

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
                    <ScanLine size={20} color={colors.primaryText} />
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
                keyExtractor={(group) => group.key}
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
                    tintColor={colors.primary}
                    colors={[colors.primary]}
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
                  const all = group.items.every((item) => selected.includes(item.id));
                  return (
                    <View style={styles.groupSection}>
                      <View style={styles.groupHeader}>
                        <View style={styles.groupHeaderText}>
                          <Text variant="bodyMedium" fontWeight="700" numberOfLines={1}>
                            {group.title}
                          </Text>
                          <Text variant="caption" color="textSecondary" numberOfLines={1}>
                            {group.subtitle ? `${t(group.subtitle)} · ` : ''}
                            {group.items.length === 1
                              ? t('1 container')
                              : t('{count} containers', { count: group.items.length })}
                          </Text>
                        </View>
                        {group.items.length > 1 ? (
                          <Pressable
                            onPress={() => toggleGroup(group.items)}
                            hitSlop={{ top: 4, bottom: 4, left: 8, right: 4 }}
                            style={({ pressed }) => [
                              styles.groupActionBtn,
                              pressed && styles.textActionPressed,
                            ]}
                            accessibilityRole="button"
                            accessibilityLabel={`${all ? t('Clear') : t('Select All')} ${group.title}`}
                          >
                            <Text variant="label" color={colors.primaryText} fontWeight="600">
                              {all ? 'Clear' : 'Select All'}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>

                      <View style={styles.groupedSurface}>
                        {group.items.map((item, idx) => {
                          const on = selected.includes(item.id);
                          const prevOn = idx > 0 && selected.includes(group.items[idx - 1].id);
                          const sourcePlace = formatPlaceLabel(defaultSource(item, kind, places)?.name);
                          return (
                            <React.Fragment key={item.id}>
                              {idx > 0 ? (
                                <View
                                  style={[
                                    styles.containerDividerWrap,
                                    on && prevOn && styles.containerRowOn,
                                  ]}
                                >
                                  <View style={styles.containerDivider} />
                                </View>
                              ) : null}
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
                                <View style={[styles.check, on && styles.checkOn]}>
                                  {on ? (
                                    <Check size={14} color={onAccentInk} strokeWidth={3} />
                                  ) : null}
                                </View>
                                <View style={styles.containerInfo}>
                                  <Text variant="code" fontWeight="700" numberOfLines={1}>
                                    {item.barcode}
                                  </Text>
                                  <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                    {item.productName} · {item.productSku}
                                  </Text>
                                </View>
                                <View style={styles.placeTag}>
                                  <MapPin size={12} color={colors.textMuted} />
                                  <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                    {sourcePlace || t('Not placed')}
                                  </Text>
                                </View>
                              </Pressable>
                            </React.Fragment>
                          );
                        })}
                      </View>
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
                  icon={ArrowRight}
                  iconPosition="right"
                  disabled={!selectedItems.length || !workflow}
                  onPress={goPlaces}
                />
              </View>
            </View>
          ) : null}

          {step === 'places' ? (
            <View style={styles.stepBody}>
              <ScrollView
                style={styles.listFlex}
                contentContainerStyle={styles.listContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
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
                          <MapPin size={18} color={colors.primaryText} />
                          <View style={{ flex: 1, gap: 2 }}>
                            <Text variant="bodyMedium" fontWeight="600">
                              {formatPlaceLabel(effectiveOutboundGate.name)}
                            </Text>
                            <Text variant="caption" color="textSecondary">
                              {t('Station')} · {effectiveOutboundGate.code}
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
                          const gateMissing = !movement?.destination && gates.length > 0;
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
                              {index > 0 ? <View style={styles.outboundDivider} /> : null}
                              <View style={styles.outboundRow}>
                                <View style={styles.moveHeader}>
                                  <View style={styles.moveIndex}>
                                    <Text
                                      variant="caption"
                                      fontWeight="700"
                                      color={colors.primaryText}
                                      style={styles.tabularNums}
                                    >
                                      {index + 1}
                                    </Text>
                                  </View>
                                  <View style={styles.outboundHeaderText}>
                                    <Text variant="code" fontWeight="700" numberOfLines={1}>
                                      {item.barcode}
                                    </Text>
                                    <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                      {item.productName}
                                    </Text>
                                  </View>
                                  {problem ? (
                                    <CircleAlert size={18} color={colors.warning} />
                                  ) : (
                                    <CheckCircle2 size={18} color={colors.success} />
                                  )}
                                </View>

                                <View style={styles.outboundRouteLine}>
                                  <Route size={13} color={colors.textMuted} />
                                  <Text
                                    variant="caption"
                                    color={sourceMissing ? 'warningText' : 'textPrimary'}
                                    fontWeight="600"
                                    numberOfLines={1}
                                    style={{ flexShrink: 1 }}
                                  >
                                    {movement?.source
                                      ? `${formatPlaceLabel(movement.source.name)}${levelSuffix}`
                                      : t('Location Unavailable On This Map')}
                                  </Text>
                                  <ArrowRight size={13} color={colors.textMuted} />
                                  <Text
                                    variant="caption"
                                    color={gateMissing ? 'primaryText' : 'textSecondary'}
                                    fontWeight="500"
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
                    <View style={styles.bulkRow}>
                      {showSourceBulk ? (
                        <View style={styles.bulkBtnSlot}>
                          <Button
                            title="Same Pick-up For All"
                            variant="outline"
                            size="sm"
                            fullWidth
                            icon={MapPin}
                            style={styles.bulkActionBtn}
                            onPress={() => setPick({ end: 'source', containerId: null })}
                          />
                        </View>
                      ) : null}
                      <View style={styles.bulkBtnSlot}>
                        <Button
                          title="Same Delivery For All"
                          variant="outline"
                          size="sm"
                          fullWidth
                          icon={MapPin}
                          style={styles.bulkActionBtn}
                          onPress={() => setPick({ end: 'destination', containerId: null })}
                        />
                      </View>
                    </View>

                    {selectedItems.map((item, index) => {
                      const movement = effectiveMovements[item.id];
                      const problem = problems[index];
                      const canEditSource = allowedSourceCount > 1 || !movement?.source;
                      const sourceRowContent = (
                        <>
                          <View style={styles.timelineCol}>
                            <View style={styles.originDot} />
                            <View style={styles.timelineStemBottom} />
                          </View>
                          <Text variant="caption" color="textSecondary" style={styles.routeRoleLabel}>
                            Pick up
                          </Text>
                          <Text
                            variant="bodyMedium"
                            fontWeight="600"
                            color={movement?.source ? colors.textPrimary : colors.primaryText}
                            numberOfLines={1}
                            style={styles.routePlaceValue}
                          >
                            {movement?.source ? formatPlaceLabel(movement.source.name) : t('Choose a place')}
                          </Text>
                          {canEditSource ? (
                            <ChevronRight size={16} color={colors.textMuted} />
                          ) : null}
                        </>
                      );
                      return (
                        <View
                          key={item.id}
                          style={[styles.moveCard, problem && styles.moveCardProblem]}
                        >
                          <View style={styles.moveHeader}>
                            <View style={styles.moveIndex}>
                              <Text
                                variant="caption"
                                fontWeight="700"
                                color={colors.primaryText}
                                style={styles.tabularNums}
                              >
                                {index + 1}
                              </Text>
                            </View>
                            <View style={{ flex: 1, minWidth: 0 }}>
                              <Text variant="code" fontWeight="700" numberOfLines={1}>
                                {item.barcode}
                              </Text>
                              <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                {item.productName}
                              </Text>
                            </View>
                            {problem ? (
                              <CircleAlert size={18} color={colors.warning} />
                            ) : (
                              <CheckCircle2 size={18} color={colors.success} />
                            )}
                          </View>

                          {/* Connected Route Timeline Inset Well */}
                          <View style={styles.routeWell}>
                            {canEditSource ? (
                              <Pressable
                                onPress={() => setPick({ end: 'source', containerId: item.id })}
                                accessibilityRole="button"
                                accessibilityLabel={`${t('Pick up at')}: ${movement?.source ? formatPlaceLabel(movement.source.name) : t('not chosen')}`}
                                style={({ pressed }) => [
                                  styles.routeNodeRow,
                                  pressed && styles.routeNodePressed,
                                ]}
                              >
                                {sourceRowContent}
                              </Pressable>
                            ) : (
                              <View style={styles.routeNodeRow}>{sourceRowContent}</View>
                            )}

                            <View style={styles.routeWellDividerRow}>
                              <View style={styles.timelineStemBridge}>
                                <View style={styles.timelineStemBridgeLine} />
                              </View>
                              <View style={styles.routeWellHairline} />
                            </View>

                            <Pressable
                              onPress={() => setPick({ end: 'destination', containerId: item.id })}
                              accessibilityRole="button"
                              accessibilityLabel={`${t('Deliver to')}: ${movement?.destination ? formatPlaceLabel(movement.destination.name) : t('not chosen')}`}
                              style={({ pressed }) => [
                                styles.routeNodeRow,
                                pressed && styles.routeNodePressed,
                              ]}
                            >
                              <View style={styles.timelineCol}>
                                <View style={styles.timelineStemTop} />
                                <View style={styles.destDot} />
                              </View>
                              <Text variant="caption" color="textSecondary" style={styles.routeRoleLabel}>
                                Deliver
                              </Text>
                              <Text
                                variant="bodyMedium"
                                fontWeight="600"
                                color={movement?.destination ? colors.textPrimary : colors.primaryText}
                                numberOfLines={1}
                                style={styles.routePlaceValue}
                              >
                                {movement?.destination ? formatPlaceLabel(movement.destination.name) : t('Choose a place')}
                              </Text>
                              <ChevronRight size={16} color={colors.textMuted} />
                            </Pressable>
                          </View>

                          {problem ? (
                            <Text variant="caption" color="warningText">
                              {t(problem)}
                            </Text>
                          ) : null}
                        </View>
                      );
                    })}
                  </>
                )}
              </ScrollView>

              <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 14) }]}>
                <Text variant="caption" color="textSecondary" style={styles.footerCaption}>
                  {placesReady
                    ? t('All trips are set.')
                    : t('{count} trips need a place.', {
                        count: problems.filter(Boolean).length,
                      })}
                </Text>
                <Button
                  title="Review"
                  icon={ArrowRight}
                  iconPosition="right"
                  disabled={!placesReady}
                  onPress={() => {
                    triggerHaptic('tap');
                    setStep('review');
                  }}
                />
              </View>
            </View>
          ) : null}

          {step === 'review' ? (
            <KeyboardAvoidingView
              style={styles.stepBody}
              behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            >
              <ScrollView
                style={styles.listFlex}
                contentContainerStyle={styles.listContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
                <View style={styles.reviewHero}>
                  <WorkflowIcon size={20} color={colors.primaryText} strokeWidth={2} />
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
                          {index > 0 ? <View style={styles.outboundDivider} /> : null}
                          <View style={styles.reviewRow}>
                            <View style={styles.moveIndex}>
                              <Text
                                variant="caption"
                                fontWeight="700"
                                color={colors.primaryText}
                                style={styles.tabularNums}
                              >
                                {index + 1}
                              </Text>
                            </View>
                            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                              <Text variant="code" fontWeight="700" numberOfLines={1}>
                                {item.barcode}
                              </Text>
                              <View style={styles.routeLine}>
                                <Text
                                  variant="bodyMedium"
                                  color="textSecondary"
                                  numberOfLines={1}
                                  style={{ flexShrink: 1 }}
                                >
                                  {formatPlaceLabel(movement?.source?.name)}
                                </Text>
                                <ArrowRight size={14} color={colors.textMuted} />
                                <Text
                                  variant="bodyMedium"
                                  fontWeight="600"
                                  numberOfLines={1}
                                  style={{ flexShrink: 1 }}
                                >
                                  {formatPlaceLabel(movement?.destination?.name)}
                                </Text>
                              </View>
                            </View>
                          </View>
                        </React.Fragment>
                      );
                    })}
                  </View>
                </View>

                {staffFields.length > 0 ? (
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
                  <View style={styles.startToggle}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text variant="bodyMedium" fontWeight="600">
                        Start on a robot right away
                      </Text>
                      <Text variant="caption" color="textSecondary">
                        The system picks a free robot for each job.
                      </Text>
                    </View>
                    <ToggleSwitch
                      value={startNow}
                      onValueChange={(next) => {
                        triggerHaptic('tap');
                        setStartNow(next);
                      }}
                      accessibilityLabel={t('Start on a robot right away')}
                    />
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
                  title={startNow && canStartJobs ? 'Create And Start' : 'Create Request'}
                  fullWidth
                  loading={pending}
                  disabled={pending}
                  onPress={() => {
                    void submit();
                  }}
                />
              </View>
            </KeyboardAvoidingView>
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
          places={allowedPlaces(kind, pick.end, places)}
          suggested={suggestedPlaces(kind, pick.end, places)}
          end={pick.end}
          bulk={!pick.containerId}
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
        !place && styles.placeButtonEmpty,
        pressed && styles.surfacePressed,
      ]}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="caption" color="textSecondary">
          {label}
        </Text>
        <Text
          variant="bodyMedium"
          fontWeight="600"
          color={place ? colors.textPrimary : colors.primaryText}
        >
          {placeLabel ?? t('Choose a place')}
        </Text>
        {place ? (
          <Text variant="caption" color="textMuted">
            {place.kind === 'location' ? t('Shelf') : t('Station')} · {place.code}
          </Text>
        ) : null}
      </View>
      <ChevronRight size={18} color={colors.textMuted} />
    </Pressable>
  );
}

function PlacePickerSheet({
  places,
  suggested,
  end,
  bulk,
  selectedEndpointId,
  map,
  onPick,
  onClose,
}: {
  places: ComposerPlace[];
  suggested: ComposerPlace[];
  end: 'source' | 'destination';
  bulk: boolean;
  selectedEndpointId?: string | null;
  map: Parameters<typeof MapViewport>[0]['map'];
  onPick: (place: ComposerPlace) => void;
  onClose: () => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [mode, setMode] = useState<'list' | 'map'>('list');
  const [query, setQuery] = useState('');
  const [all, setAll] = useState(suggested.length === 0);
  const list = useMemo(
    () => searchPlaces(all || query ? places : suggested, query),
    [all, query, places, suggested],
  );
  const title =
    end === 'source'
      ? bulk
        ? 'Pick-up place for all'
        : 'Pick-up place'
      : bulk
        ? 'Delivery place for all'
        : 'Delivery place';

  return (
    <BottomSheet onClose={onClose} accessibilityLabel={title}>
      <View style={styles.placeSheet}>
        <Text variant="title">{title}</Text>
        <SegmentedControl
          value={mode}
          onChange={setMode}
          accessibilityLabel="Place picker mode"
          options={[
            { label: 'List', value: 'list' },
            { label: 'Map', value: 'map' },
          ]}
        />

        {mode === 'list' ? (
          <View style={styles.placeListMode}>
            <TextField
              value={query}
              onChangeText={setQuery}
              placeholder="Search shelf or station"
              leftIcon={<Search size={16} color={colors.textMuted} />}
              showClearButton
              autoCorrect={false}
            />
            {!query && suggested.length && places.length > suggested.length ? (
              <View style={styles.bulkRow}>
                <Button
                  title="Suggested"
                  size="sm"
                  variant={all ? 'ghost' : 'secondary'}
                  icon={List}
                  onPress={() => setAll(false)}
                />
                <Button
                  title="All Places"
                  size="sm"
                  variant={all ? 'secondary' : 'ghost'}
                  onPress={() => setAll(true)}
                />
              </View>
            ) : null}

            <FlatList
              data={list}
              keyExtractor={(place) => place.key}
              style={styles.placeList}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              ListEmptyComponent={<EmptyState compact title="No Place Found" />}
              renderItem={({ item: place, index }) => {
                const isSelected = Boolean(
                  selectedEndpointId && place.endpointId === selectedEndpointId,
                );
                return (
                  <Pressable
                    onPress={() => onPick(place)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    style={({ pressed }) => [
                      styles.placeOption,
                      index > 0 && styles.placeOptionBorder,
                      isSelected && styles.placeOptionSelected,
                      pressed && !isSelected && styles.surfacePressed,
                    ]}
                  >
                    {place.kind === 'location' ? (
                      <Box
                        size={18}
                        color={isSelected ? colors.primaryText : colors.textSecondary}
                        strokeWidth={1.9}
                      />
                    ) : (
                      <MapPin
                        size={18}
                        color={isSelected ? colors.primaryText : colors.textSecondary}
                        strokeWidth={1.9}
                      />
                    )}
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text
                        variant="bodyMedium"
                        fontWeight="600"
                        color={isSelected ? colors.primaryText : colors.textPrimary}
                        numberOfLines={1}
                      >
                        {formatPlaceLabel(place.name)}
                      </Text>
                      <Text variant="caption" color="textSecondary" numberOfLines={1}>
                        {place.kind === 'location' ? t('Shelf') : t('Station')} · {place.code}
                      </Text>
                    </View>
                    {isSelected ? (
                      <Check size={17} color={colors.primaryText} strokeWidth={2.3} />
                    ) : null}
                  </Pressable>
                );
              }}
            />
          </View>
        ) : (
          <View style={styles.mapPick}>
            <Text variant="caption" color="textSecondary">
              Tap a station on the map to choose it.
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
                  if (place) onPick(place);
                }}
              />
            </View>
            <View style={styles.mapHintRow}>
              <MapIcon size={14} color={colors.textMuted} />
              <Text variant="caption" color="textMuted">
                Chargers and parking spots cannot be chosen.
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
  onOpenJob,
  onOpenRequest,
  onDone,
}: {
  receipt: {
    created: CreateTransportRequestResponse;
    queued: QueueTransportRequestResponse | null;
    queueError: string | null;
    started: JobStartResult[];
  };
  onOpenJob: (jobId: string) => void;
  onOpenRequest: () => void;
  onDone: () => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const jobs = receipt.queued?.jobs ?? [];

  return (
    <View style={styles.stepBody}>
      <ScrollView
        style={styles.listFlex}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.receiptHero}>
          <View style={styles.receiptIconBadge}>
            <CheckCircle2 size={26} color={colors.successText} strokeWidth={2.1} />
          </View>
          <Text variant="title" style={styles.tabularNums}>
            {receipt.created.requestCode}
          </Text>
          <Text variant="bodyMedium" color="textSecondary" textAlign="center">
            {receipt.queued
              ? jobs.length === 1
                ? t('1 job created')
                : t('{count} jobs created', { count: jobs.length })
              : t('Submitted. It could not be queued yet.')}
          </Text>
          {receipt.queueError ? (
            <View style={styles.warningBox}>
              <CircleAlert size={16} color={colors.warningText} />
              <Text variant="caption" color="warningText" style={{ flex: 1 }}>
                {receipt.queueError}
              </Text>
            </View>
          ) : null}
        </View>

        {jobs.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text variant="label" color="textSecondary" style={styles.sectionEyebrow}>
              {t('Jobs ({count})', { count: jobs.length })}
            </Text>
            <View style={styles.groupedSurface}>
              {jobs.map((job, index) => {
                const start = receipt.started.find((item) => item.jobId === job.jobId);
                const statusTone = start?.error
                  ? 'warning'
                  : start
                    ? 'info'
                    : 'neutral';
                const statusLabel = start?.error
                  ? 'Queued'
                  : start
                    ? 'Running'
                    : 'Queued';
                const subtitle = start
                  ? start.error ?? t('Running on {robot}', { robot: start.robot ?? t('a robot') })
                  : t('Queued');

                return (
                  <React.Fragment key={job.jobId}>
                    {index > 0 ? <View style={styles.outboundDivider} /> : null}
                    <Pressable
                      onPress={() => {
                        triggerHaptic('tap');
                        onOpenJob(job.jobId);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`${job.jobNo}, ${subtitle}`}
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
                        <Text
                          variant="caption"
                          color={start?.error ? 'warningText' : 'textSecondary'}
                          numberOfLines={2}
                        >
                          {subtitle}
                        </Text>
                      </View>
                      <StatusPill
                        status={statusLabel}
                        label={statusLabel}
                        tone={statusTone}
                        size="sm"
                      />
                      <ChevronRight size={17} color={colors.textMuted} />
                    </Pressable>
                  </React.Fragment>
                );
              })}
            </View>
          </View>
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
            variant="outline"
            fullWidth
            onPress={onOpenRequest}
          />
        </View>
        <View style={styles.bulkBtnSlot}>
          <Button title="Done" fullWidth onPress={onDone} />
        </View>
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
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
      gap: 16,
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
    },
    progressSegmentActive: {
      backgroundColor: colors.primary,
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
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: radii.md,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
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
    groupSection: {
      gap: 8,
    },
    groupHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      paddingHorizontal: 4,
    },
    groupHeaderText: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    groupActionBtn: {
      minHeight: 44,
      justifyContent: 'center',
      paddingHorizontal: 4,
    },
    groupedSurface: {
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    containerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 54,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    containerRowOn: {
      backgroundColor: colors.primaryLight,
    },
    containerDividerWrap: {
      backgroundColor: colors.surface,
    },
    containerDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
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
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    containerInfo: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    placeTag: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      maxWidth: 118,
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
    sectionEyebrow: {
      paddingLeft: 4,
      fontWeight: '600',
    },
    staticGateCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    outboundRow: {
      paddingHorizontal: 14,
      paddingVertical: 12,
      gap: 8,
    },
    outboundHeaderText: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    outboundRouteLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingLeft: 34,
    },
    outboundDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
      marginLeft: 14,
    },
    bulkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    bulkBtnSlot: {
      flex: 1,
    },
    bulkActionBtn: {
      backgroundColor: colors.surface,
    },
    moveCard: {
      gap: 10,
      padding: 14,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    moveCardProblem: {
      borderColor: colors.warningBorder,
    },
    moveHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    moveIndex: {
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.primaryLight,
    },
    routeWell: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    routeNodeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 46,
      paddingHorizontal: 12,
    },
    routeNodePressed: {
      backgroundColor: colors.surfaceMuted,
    },
    timelineCol: {
      width: 12,
      alignSelf: 'stretch',
      alignItems: 'center',
      justifyContent: 'center',
    },
    originDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      borderWidth: 2,
      borderColor: colors.textSecondary,
      backgroundColor: colors.surface,
    },
    destDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.primary,
    },
    timelineStemBottom: {
      position: 'absolute',
      top: '50%',
      bottom: 0,
      marginTop: 4,
      width: 1.5,
      backgroundColor: colors.borderStrong,
    },
    timelineStemTop: {
      position: 'absolute',
      top: 0,
      bottom: '50%',
      marginBottom: 4,
      width: 1.5,
      backgroundColor: colors.borderStrong,
    },
    routeWellDividerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      height: 1,
      paddingLeft: 12,
    },
    timelineStemBridge: {
      width: 12,
      alignSelf: 'stretch',
      alignItems: 'center',
    },
    timelineStemBridgeLine: {
      width: 1.5,
      height: '100%',
      backgroundColor: colors.borderStrong,
    },
    routeWellHairline: {
      flex: 1,
      height: StyleSheet.hairlineWidth,
      marginLeft: 10,
      backgroundColor: colors.border,
    },
    routeRoleLabel: {
      width: 56,
    },
    routePlaceValue: {
      flex: 1,
      textAlign: 'right',
    },
    placeButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      padding: 14,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    placeButtonEmpty: {
      borderColor: colors.primaryBorder,
      backgroundColor: colors.primaryLight,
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
    inputsCard: {
      padding: 16,
      gap: 14,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    reviewRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    routeLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    startToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      padding: 14,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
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
      paddingHorizontal: 20,
      paddingBottom: 16,
      gap: 12,
    },
    placeListMode: {
      flex: 1,
      gap: 10,
    },
    placeList: {
      flex: 1,
    },
    placeOption: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 52,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: radii.md,
    },
    placeOptionBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    placeOptionSelected: {
      backgroundColor: colors.primaryLight,
    },
    mapPick: {
      flex: 1,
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
    receiptHero: {
      alignItems: 'center',
      gap: 8,
      padding: 20,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    receiptIconBadge: {
      width: 48,
      height: 48,
      borderRadius: 24,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.successBg,
    },
    receiptJobRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 56,
      paddingHorizontal: 14,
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
