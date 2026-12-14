import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  KeyboardAvoidingView,
  LayoutAnimation,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  FileText,
  MapPin,
  Printer,
  QrCode,
  ScanLine,
  Truck,
  XCircle,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { ApiError, getUserErrorMessage } from '../../shared/api/client';
import { mobileCapabilities } from '../../shared/api/capabilities';
import { getActiveMapVersion, getMapVersionDetail } from '../../shared/api/navigationApi';
import {
  addStockVoucherLines,
  cancelStockVoucher,
  closeStockVoucherShort,
  confirmStockVoucher,
  createContainerBatch,
  getStockVoucher,
  setContainerContents,
} from '../../shared/api/warehouseApi';
import { toast } from '../../shared/context/ToastContext';
import { localizeServerMessage, t } from '../../shared/i18n';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { Code128View, QrCodeView } from '../../shared/scan/CodeViews';
import { printLabels } from '../../shared/scan/printLabels';
import { qrPayload } from '../../shared/scan/scanCodes';
import { Scanner } from '../../shared/scan/Scanner';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import {
  Button,
  CurvedChevronRight,
  EmptyState,
  ProgressMeter,
  ReceiptSeam,
  ScreenHeader,
  StatusPill,
  Text,
  TextField,
} from '../../shared/ui';
import { RotatingChevron, SPRING_POP, useReducedMotionPreference } from '../../shared/motion';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  clearPendingBatch,
  inboundBatchProblem,
  isDefinitiveBatchRejection,
  isPendingBatchForVoucher,
  reconcilePendingBatchWithVoucher,
  runPersistentBatchAllocation,
} from './inboundBatch';
import { preparationDeviceStore } from './preparationDeviceStore';
import {
  canAllocateInboundBatch,
  canCreateVoucher,
  canReadVouchers,
  uncertainDraftWrite,
  voucherDate,
  voucherLineLocation,
} from './stockVoucherData';
import { useVoucherPreparation } from './useVoucherPreparation';
import { emptyPreparation } from './voucherPreparation';
import { VoucherDraftWorkspace } from './VoucherDraftWorkspace';

function formatSlipQuantity(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

function SlipStampBadge({
  status,
  colors,
}: {
  status: string;
  colors: ThemeColors;
}) {
  const reducedMotion = useReducedMotionPreference();
  const isCompleted = status === 'COMPLETED';
  const isStamped = status === 'COMPLETED' || status === 'CANCELLED';
  const scale = useSharedValue(isCompleted && !reducedMotion ? 1.18 : 1);

  useEffect(() => {
    if (!isCompleted || reducedMotion) {
      scale.value = 1;
      return;
    }
    scale.value = 1.18;
    scale.value = withSpring(1, SPRING_POP);
  }, [isCompleted, reducedMotion, scale]);

  const animStyle = useAnimatedStyle(
    () => ({
      transform: [
        { rotate: isStamped ? '-2.5deg' : '0deg' },
        { scale: scale.value },
      ],
    }),
    Platform.OS === 'web' ? [scale, isStamped] : undefined,
  );

  const tone =
    status === 'COMPLETED'
      ? { bg: colors.successBg, border: colors.success, fg: colors.successText, label: 'Completed', Icon: CheckCircle2 }
      : status === 'CONFIRMED'
        ? { bg: colors.primaryLight, border: colors.primaryBorder, fg: colors.primaryText, label: 'Confirmed', Icon: CheckCircle2 }
        : status === 'CANCELLED'
          ? { bg: colors.dangerBg, border: colors.danger, fg: colors.dangerText, label: 'Cancelled', Icon: XCircle }
          : { bg: colors.surface, border: colors.borderStrong, fg: colors.textSecondary, label: 'Draft', Icon: Clock };

  const IconCmp = tone.Icon;

  return (
    <Animated.View
      style={[
        stampStyles.outer,
        { backgroundColor: tone.bg, borderColor: tone.border },
        animStyle,
      ]}
    >
      <View style={[stampStyles.inner, { borderColor: tone.border }]}>
        <IconCmp size={12} color={tone.fg} strokeWidth={2.5} />
        <Text variant="caption" style={[stampStyles.label, { color: tone.fg }]}>
          {tone.label}
        </Text>
      </View>
    </Animated.View>
  );
}

const stampStyles = StyleSheet.create({
  outer: {
    padding: 2,
    borderRadius: 6,
    borderCurve: 'continuous',
    borderWidth: 1.5,
    flexShrink: 0,
  },
  inner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  label: {
    fontSize: 10.5,
    lineHeight: 13,
    fontWeight: '700',
    letterSpacing: 0.75,
    textTransform: 'uppercase',
  },
});

export function StockVoucherDetailScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const { params, goBack, navigate } = useNavigation();
  const insets = useSafeAreaInsets();
  const client = useQueryClient();
  const voucherId = typeof params?.voucherId === 'string' ? params.voucherId : '';
  const allowed = canReadVouchers(session);

  const query = useQuery({
    queryKey: ['stock-voucher', session?.id, voucherId],
    queryFn: ({ signal }) => getStockVoucher(voucherId, signal),
    enabled: allowed && !!voucherId,
    staleTime: 0,
    refetchInterval: (q) =>
      q.state.data && ['COMPLETED', 'CANCELLED'].includes(q.state.data.status) ? false : 15_000,
    retry: false,
  });

  const denied = query.error instanceof ApiError && [401, 403].includes(query.error.status);
  const data = allowed && !denied && query.data?.id === voucherId ? query.data : undefined;
  const inbound = data?.type === 'INBOUND';
  const places = usePlaceDirectory();
  const isDraft = data?.status === 'DRAFT';
  const prep = useVoucherPreparation(
    session?.id || '',
    isDraft ? data?.warehouseId || '' : '',
    voucherId,
    data?.type || 'INBOUND',
  );

  const [acting, setActing] = useState(false);
  const [outboundReady, setOutboundReady] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [closingShort, setClosingShort] = useState(false);
  const [closeReason, setCloseReason] = useState('');
  const [actionError, setActionError] = useState<string | null>(() =>
    typeof params?.batchError === 'string' ? params.batchError : null,
  );

  const alive = useRef(true);
  const pending = useRef(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current?.abort();
    };
  }, [session?.id, voucherId]);

  useEffect(() => {
    setActionError(typeof params?.batchError === 'string' ? params.batchError : null);
    setConfirmingCancel(false);
    setClosingShort(false);
    setCloseReason('');
    setChecked([]);
    setShowCode(false);
    setScanning(false);
    setOutboundReady(false);
  }, [voucherId, params?.batchError]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    if (!acting && !closingShort && !confirmingCancel) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (acting) return true;
      if (closingShort) {
        setClosingShort(false);
        setCloseReason('');
        return true;
      }
      if (confirmingCancel) {
        setConfirmingCancel(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [acting, closingShort, confirmingCancel]);

  useEffect(() => {
    if (data && data.status !== 'DRAFT') setConfirmingCancel(false);
  }, [data?.status]);

  /** Lines still waiting for a robot: not done and not dropped when the voucher was closed short. */
  const openLines = useMemo(
    () => (data?.lines ?? []).filter(line => !line.done && !line.closedShort),
    [data?.lines],
  );
  /** Open lines whose Container is where the trip starts (received for inbound, on its shelf for outbound). */
  const dispatchLines = useMemo(
    () =>
      openLines.filter(line =>
        data?.type === 'INBOUND'
          ? line.containerStatus === 'CREATED' || line.containerStatus === 'PACKED'
          : line.containerStatus === 'STORED',
      ),
    [openLines, data?.type],
  );
  const hasServerBatchLines =
    !!data && inbound && data.lines.length > 0 && data.lines.every(line => line.contentsQuantity != null);
  const hasPendingBatch = Boolean(
    data &&
      inbound &&
      data.status === 'DRAFT' &&
      !data.lines.length &&
      prep.ready &&
      isPendingBatchForVoucher(prep.value.pendingBatch, data.warehouseId, data.id),
  );

  useEffect(() => {
    if (!data || !prep.ready || !prep.value.pendingBatch) return;
    if (data.lines.length > 0 || data.status !== 'DRAFT') {
      const reconciled = reconcilePendingBatchWithVoucher(prep.value, data);
      prep.reset(reconciled);
      void preparationDeviceStore.write(prep.scope, reconciled).catch(() => {});
    }
  }, [data?.lines.length, data?.status, prep.ready, prep.value.pendingBatch]);

  const selectedIds = Object.keys(prep.value.selected);
  const needsEndpointLabels =
    Boolean(data?.warehouseId) && data!.lines.some(line => !line.currentStorageLocationCode && !!line.currentEndpointId);
  const mapEndpointsQuery = useQuery({
    queryKey: ['warehouse-map-endpoints', session?.id, data?.warehouseId],
    queryFn: async ({ signal }) => {
      const active = await getActiveMapVersion(data!.warehouseId, signal);
      if (!active) return [];
      return (await getMapVersionDetail(active.id, signal)).endpoints;
    },
    enabled: needsEndpointLabels,
    staleTime: 60_000,
    retry: false,
  });
  const endpointLabelById = useMemo(
    () => new Map((mapEndpointsQuery.data ?? []).map(ep => [ep.id, ep.name || ep.code])),
    [mapEndpointsQuery.data],
  );
  const locationLabelByCode = useMemo(
    () => new Map(places.locations.map(loc => [loc.code, loc.name || loc.code])),
    [places.locations],
  );

  const allocateBatch = async () => {
    const canRetryPending = hasPendingBatch;
    const canSubmitNew =
      !!prep.value.groups?.length && !inboundBatchProblem(prep.value.requestedCount, prep.value.groups);
    if (
      pending.current ||
      acting ||
      !data ||
      !inbound ||
      data.status !== 'DRAFT' ||
      data.lines.length > 0 ||
      !prep.ready ||
      !canAllocateInboundBatch(session) ||
      !mobileCapabilities.createContainer ||
      (!canRetryPending && !canSubmitNew)
    ) {
      return;
    }
    pending.current = true;
    setActing(true);
    setActionError(null);
    const controller = new AbortController();
    request.current = controller;
    let nextPrep = prep.value;
    try {
      const outcome = await runPersistentBatchAllocation({
        prep: prep.value,
        warehouseId: data.warehouseId,
        voucherId: data.id,
        onStage: (staged) => {
          nextPrep = staged;
          // Update slot state before persisting so an unmount flush cannot erase pendingBatch.
          prep.reset(staged);
        },
        persist: (staged) => preparationDeviceStore.write(prep.scope, staged),
        submit: (body) => createContainerBatch(body, controller.signal),
        shouldStop: () => !alive.current || controller.signal.aborted,
      });
      nextPrep = outcome.nextPrep;
      if (outcome.status === 'persist_failed') {
        if (alive.current && !controller.signal.aborted) {
          setActionError(t('Could not save the batch request on this device. Try again.'));
        }
        return;
      }
      if (outcome.status === 'aborted' || !alive.current || controller.signal.aborted) return;
      const batch = outcome.result;
      if (!alive.current || controller.signal.aborted) return;
      const cleared = clearPendingBatch(nextPrep);
      prep.reset(cleared);
      void preparationDeviceStore.write(prep.scope, cleared).catch(() => {});
      if (batch.stockVoucher) {
        client.setQueryData(['stock-voucher', session?.id, data.id], batch.stockVoucher);
      } else {
        void query.refetch();
      }
      void client.invalidateQueries({ queryKey: ['stock-vouchers', session?.id] });
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
    } catch (failure) {
      if (!alive.current || controller.signal.aborted) return;
      if (isDefinitiveBatchRejection(failure)) {
        const cleared = clearPendingBatch(nextPrep);
        prep.reset(cleared);
        void preparationDeviceStore.write(prep.scope, cleared).catch(() => {});
      } else if (uncertainDraftWrite(failure) || (failure instanceof ApiError && failure.status === 409)) {
        void query.refetch();
      }
      setActionError(getUserErrorMessage(failure, 'Could not allocate container barcodes. Try again.'));
    } finally {
      pending.current = false;
      if (alive.current) setActing(false);
    }
  };

  const attachOutboundLines = async () => {
    if (
      pending.current ||
      acting ||
      !data ||
      inbound ||
      data.status !== 'DRAFT' ||
      data.lines.length > 0 ||
      !prep.ready ||
      !selectedIds.length ||
      !canCreateVoucher(session)
    ) {
      return;
    }
    pending.current = true;
    setActing(true);
    setActionError(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      const updated = await addStockVoucherLines(data.id, selectedIds, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      prep.reset(emptyPreparation(data.type));
      void preparationDeviceStore.write(prep.scope, emptyPreparation(data.type)).catch(() => {});
      client.setQueryData(['stock-voucher', session?.id, data.id], updated);
      void client.invalidateQueries({ queryKey: ['stock-vouchers', session?.id] });
      void client.invalidateQueries({ queryKey: ['outbound-voucher-preview'] });
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['container-detail-context'] });
    } catch (failure) {
      if (!alive.current || controller.signal.aborted) return;
      void query.refetch();
      setActionError(getUserErrorMessage(failure, 'Could not save selected containers to this draft. Try again.'));
    } finally {
      pending.current = false;
      if (alive.current) setActing(false);
    }
  };

  const confirmVoucher = async () => {
    if (
      pending.current ||
      acting ||
      !data ||
      data.status !== 'DRAFT' ||
      !data.lines.length ||
      !canCreateVoucher(session) ||
      !mobileCapabilities.confirmStockVoucher
    ) {
      return;
    }
    const missingContentLines = inbound && !hasServerBatchLines
      ? data.lines.filter((line) => line.contentsQuantity == null)
      : [];
    const contentUpdates: { containerId: string; quantity: number }[] = [];
    for (const line of missingContentLines) {
      const rawQty = prep.value.contents[line.containerId]?.quantity ?? '';
      const parsedQty = Number(rawQty.trim().replace(',', '.'));
      if (!/^\d+(?:[.,]\d{1,3})?$/.test(rawQty.trim()) || !Number.isFinite(parsedQty) || parsedQty <= 0) {
        setActionError(t('{code}: enter how many goods it holds.', { code: line.containerBarcode }));
        return;
      }
      contentUpdates.push({ containerId: line.containerId, quantity: parsedQty });
    }
    pending.current = true;
    setActing(true);
    setActionError(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      for (let i = 0; i < contentUpdates.length; i += 200) {
        await setContainerContents(contentUpdates.slice(i, i + 200), controller.signal);
        if (!alive.current || controller.signal.aborted) return;
      }
      const confirmed = await confirmStockVoucher(data.id, data.type, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      client.setQueryData(['stock-voucher', session?.id, data.id], confirmed);
      void client.invalidateQueries({ queryKey: ['stock-vouchers', session?.id] });
      void client.invalidateQueries({ queryKey: ['inventory-stock'] });
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inbound-awaiting-containers'] });
      void client.invalidateQueries({ queryKey: ['outbound-voucher-preview'] });
      void client.invalidateQueries({ queryKey: ['container-detail-context'] });
    } catch (failure) {
      if (!alive.current || controller.signal.aborted) return;
      if (uncertainDraftWrite(failure)) void query.refetch();
      setActionError(getUserErrorMessage(failure, 'The voucher could not be confirmed. Try again.'));
    } finally {
      pending.current = false;
      if (alive.current) setActing(false);
    }
  };

  /** A CONFIRMED voucher whose remaining Containers will not be moved: close those lines and keep what is done. */
  const closeShort = async () => {
    if (
      pending.current ||
      acting ||
      !data ||
      data.status !== 'CONFIRMED' ||
      !closeReason.trim() ||
      !canCreateVoucher(session)
    ) {
      return;
    }
    pending.current = true;
    setActing(true);
    setActionError(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      const closed = await closeStockVoucherShort(data.id, closeReason, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      setClosingShort(false);
      setCloseReason('');
      client.setQueryData(['stock-voucher', session?.id, data.id], closed);
      void client.invalidateQueries({ queryKey: ['stock-vouchers', session?.id] });
      void client.invalidateQueries({ queryKey: ['inventory-stock'] });
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inbound-awaiting-containers'] });
      void client.invalidateQueries({ queryKey: ['outbound-voucher-preview'] });
      void client.invalidateQueries({ queryKey: ['container-detail-context'] });
    } catch (failure) {
      if (!alive.current || controller.signal.aborted) return;
      if (uncertainDraftWrite(failure)) void query.refetch();
      setActionError(getUserErrorMessage(failure, 'The voucher could not be closed. Try again.'));
    } finally {
      pending.current = false;
      if (alive.current) setActing(false);
    }
  };

  const cancelDraft = async () => {
    if (pending.current || acting || !data || data.status !== 'DRAFT' || !canCreateVoucher(session)) {
      return;
    }
    pending.current = true;
    setActing(true);
    setActionError(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      const cancelled = await cancelStockVoucher(data.id, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      if (prep.ready) {
        prep.reset(emptyPreparation(data.type));
        void prep.persist().catch(() => {});
      }
      setConfirmingCancel(false);
      client.setQueryData(['stock-voucher', session?.id, data.id], cancelled);
      void client.invalidateQueries({ queryKey: ['stock-vouchers', session?.id] });
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inbound-awaiting-containers'] });
      void client.invalidateQueries({ queryKey: ['outbound-voucher-preview'] });
      void client.invalidateQueries({ queryKey: ['container-detail-context'] });
    } catch (failure) {
      if (!alive.current || controller.signal.aborted) return;
      if (uncertainDraftWrite(failure)) void query.refetch();
      setActionError(getUserErrorMessage(failure, 'The draft voucher could not be cancelled. Try again.'));
    } finally {
      pending.current = false;
      if (alive.current) setActing(false);
    }
  };

  const progressPct =
    data && data.containerCount > 0 ? Math.min(100, Math.round((data.doneCount / data.containerCount) * 100)) : 0;

  const slipSummary = useMemo(() => {
    if (!data) return { products: 0, totalUnitsLabel: '—' };
    const products = new Set(data.lines.map(line => line.productSku || line.productName).filter(Boolean)).size;
    let total = 0;
    let hasQty = false;
    for (const line of data.lines) {
      if (line.contentsQuantity != null && Number.isFinite(line.contentsQuantity)) {
        total += line.contentsQuantity;
        hasQty = true;
      }
    }
    return {
      products,
      totalUnitsLabel: hasQty ? formatSlipQuantity(total) : '—',
    };
  }, [data]);

  const slipAccentColor =
    data?.status === 'COMPLETED'
      ? colors.success
      : data?.status === 'CONFIRMED'
        ? colors.primary
        : data?.status === 'CANCELLED'
          ? colors.danger
          : colors.borderStrong;

  const metaRows = useMemo(() => {
    if (!data) return [];
    const items: Array<{ key: string; label: string; value: string; selectable?: boolean; tabular?: boolean }> = [
      {
        key: 'warehouse',
        label: 'Warehouse',
        value: data.warehouseName || data.warehouseCode || t('Warehouse not reported'),
      },
    ];
    if (data.referenceNo) {
      items.push({ key: 'reference', label: 'Reference', value: data.referenceNo, selectable: true });
    }
    if (data.note) {
      items.push({ key: 'note', label: 'Note', value: data.note });
    }
    items.push({ key: 'created', label: 'Created', value: voucherDate(data.createdAt), tabular: true });
    if (data.confirmedAt) {
      items.push({ key: 'confirmed', label: 'Confirmed', value: voucherDate(data.confirmedAt), tabular: true });
    }
    if (data.completedAt) {
      items.push({ key: 'completed', label: 'Completed', value: voucherDate(data.completedAt), tabular: true });
    }
    if (data.cancelledAt) {
      items.push({ key: 'cancelled', label: 'Cancelled', value: voucherDate(data.cancelledAt), tabular: true });
    }
    return items;
  }, [data]);

  const showContainersCard =
    Boolean(data) && (data!.status !== 'DRAFT' || hasServerBatchLines || !inbound) && data!.lines.length > 0;
  const canCloseShort = Boolean(data && data.status === 'CONFIRMED' && openLines.length > 0 && canCreateVoucher(session));
  const canCancelDraft = Boolean(data && data.status === 'DRAFT' && canCreateVoucher(session));

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title={data ? (inbound ? 'Inbound Voucher' : 'Outbound Voucher') : 'Voucher Details'}
        subtitle={data?.code}
        canGoBack
        onBack={() => {
          if (acting) return;
          if (closingShort) {
            setClosingShort(false);
            setCloseReason('');
            return;
          }
          if (confirmingCancel) {
            setConfirmingCancel(false);
            return;
          }
          goBack();
        }}
        rightAction={data ? <StatusPill status={data.status} /> : undefined}
      />

      {!allowed || !voucherId ? (
        <EmptyState title={!allowed ? 'Voucher Access Unavailable' : 'No Voucher Selected'} />
      ) : !data ? (
        query.isPending ? (
          <View style={styles.state}>
            <ActivityIndicator color={colors.textPrimary} />
            <Text variant="body" color="textSecondary">
              Loading Voucher…
            </Text>
          </View>
        ) : (
          <EmptyState
            icon={FileText}
            title="Voucher Unavailable"
            message={getUserErrorMessage(query.error, 'This voucher could not be loaded.')}
            actionTitle="Retry"
            onAction={() => { void query.refetch(); }}
          />
        )
      ) : (
        <KeyboardAvoidingView
          style={styles.flexOne}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + 56 : 0}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={[
              styles.content,
              data.status !== 'DRAFT' && { paddingBottom: Math.max(insets.bottom, 16) + 20 },
            ]}
            refreshControl={
              <RefreshControl
                refreshing={query.isRefetching}
                onRefresh={() => { void query.refetch(); }}
                tintColor={colors.textPrimary}
              />
            }
          >
            {query.isError ? (
              <View style={styles.errorBanner}>
                <Text variant="caption" color="dangerText" style={styles.flexText}>
                  Could not refresh. Showing the last loaded voucher.
                </Text>
                <Button title="Retry" variant="outline" size="sm" onPress={() => { void query.refetch(); }} />
              </View>
            ) : null}

            {/* Block 1: Official Electronic Warehouse Voucher Document */}
            <View style={styles.heroCard}>
              <View style={[styles.slipAccentBar, { backgroundColor: slipAccentColor }]} />

              {/* Tinted Slip Classification Band + Architectural Stamp */}
              <View style={styles.slipMastheadBand}>
                <View style={styles.slipTypeCluster}>
                  <View
                    style={[
                      styles.slipDirIcon,
                      inbound
                        ? { backgroundColor: colors.successBg, borderColor: colors.successBorder }
                        : { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder },
                    ]}
                  >
                    {inbound ? (
                      <ArrowDownLeft size={15} color={colors.successText} strokeWidth={2.3} />
                    ) : (
                      <ArrowUpRight size={15} color={colors.primaryText} strokeWidth={2.3} />
                    )}
                  </View>
                  <View style={styles.flexCol}>
                    <Text mono color="textMuted" numberOfLines={1} style={styles.slipBrandMicro}>
                      WAROTRANS WMS
                    </Text>
                    <Text variant="caption" color="textPrimary" numberOfLines={1} style={styles.slipTypeEyebrow}>
                      {inbound ? 'Electronic Inbound Slip' : 'Electronic Outbound Slip'}
                    </Text>
                  </View>
                </View>
                <SlipStampBadge status={data.status} colors={colors} />
              </View>

              <View style={styles.heroTop}>
                {/* Full-Width Document Number & Warehouse */}
                <View style={styles.slipCodeBlock}>
                  <Text
                    display="bold"
                    selectable
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.82}
                    style={[styles.slipCodeDisplay, styles.tabular]}
                  >
                    {data.code}
                  </Text>
                  <Text variant="caption" color="textSecondary" numberOfLines={1}>
                    {data.warehouseName || data.warehouseCode || t('Warehouse not reported')}
                  </Text>
                </View>

                {/* Integrated Scannable Code 128 Strip (tap to expand full QR & Print) */}
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    if (Platform.OS !== 'web') {
                      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                    }
                    setShowCode(value => !value);
                  }}
                  style={({ pressed }) => [styles.inlineBarcodeStrip, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showCode }}
                  accessibilityLabel={t(showCode ? 'Hide Voucher Code' : 'Show Voucher Code')}
                >
                  <View style={styles.inlineBarcodeWrap}>
                    <Code128View value={data.code} width={186} height={28} />
                  </View>
                  <View style={styles.qrTogglePill}>
                    <QrCode size={14} color="#111827" strokeWidth={2} />
                    <Text variant="caption" fontWeight="600" style={styles.qrToggleLabel}>
                      {showCode ? t('Hide') : 'QR'}
                    </Text>
                    <RotatingChevron expanded={showCode} size={13} color="#475569" />
                  </View>
                </Pressable>

                {showCode ? (
                  <View style={styles.codeExpandedInline}>
                    <View style={styles.codeTicket}>
                      <Text variant="caption" style={styles.ticketHeaderBrand}>
                        {inbound ? 'WAROTRANS · INBOUND SLIP' : 'WAROTRANS · OUTBOUND SLIP'}
                      </Text>
                      <QrCodeView value={qrPayload('VOUCHER', data.code)} size={164} />
                      <Text variant="code" selectable style={styles.ticketCode}>
                        {data.code}
                      </Text>
                    </View>
                    <Button
                      title="Print Voucher Code"
                      icon={Printer}
                      variant="secondary"
                      fullWidth
                      onPress={() => {
                        void printLabels(
                          [
                            {
                              code: data.code,
                              qr: qrPayload('VOUCHER', data.code),
                              title: inbound ? t('Inbound voucher') : t('Outbound voucher'),
                              subtitle: voucherDate(data.createdAt),
                            },
                          ],
                          data.code,
                        ).catch(() => {
                          toast.error(t('Could not open the print dialog.'));
                        });
                      }}
                    />
                  </View>
                ) : null}

                {/* Status-Specific Execution Band */}
                {data.status === 'CONFIRMED' ? (
                  <View style={styles.progressBand}>
                    <View style={styles.progressHeader}>
                      <Text variant="caption" fontWeight="600" color="textSecondary" style={styles.tabular}>
                        {inbound
                          ? t('{done} of {total} put away', { done: data.doneCount, total: data.containerCount })
                          : t('{done} of {total} shipped', { done: data.doneCount, total: data.containerCount })}
                      </Text>
                      <Text mono color="textPrimary" style={[styles.progressPctText, styles.tabular]}>
                        {`${progressPct}%`}
                      </Text>
                    </View>
                    <ProgressMeter
                      value={progressPct}
                      tone={data.doneCount >= data.containerCount && data.containerCount > 0 ? 'success' : 'primary'}
                      height={5}
                    />
                  </View>
                ) : data.status === 'COMPLETED' && !data.closedShortAt ? (
                  <View style={styles.completedRibbon}>
                    <CheckCircle2 size={15} color={colors.successText} strokeWidth={2.2} />
                    <Text variant="caption" fontWeight="600" color="successText" style={styles.flexText}>
                      {inbound
                        ? t('All {count} containers put away', { count: data.doneCount })
                        : t('All {count} containers shipped', { count: data.doneCount })}
                    </Text>
                    {data.completedAt ? (
                      <Text variant="caption" color="successText" style={styles.tabular}>
                        {voucherDate(data.completedAt)}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>

              {data.closedShortAt ? (
                <View style={styles.closedShortBanner}>
                  <AlertTriangle size={15} color={colors.warningText} />
                  <View style={styles.flexCol}>
                    <Text variant="caption" fontWeight="600" color="warningText">
                      {(() => {
                        const shortCount = data.closedShortCount ?? 0;
                        const prefix = shortCount > 0
                          ? t(
                            shortCount === 1
                              ? 'Closed short ({count} container)'
                              : 'Closed short ({count} containers)',
                            { count: shortCount },
                          )
                          : t('Closed short');
                        return data.closedShortReason
                          ? `${prefix}: ${localizeServerMessage(null, data.closedShortReason)}`
                          : prefix;
                      })()}
                    </Text>
                    <Text variant="caption" color="textSecondary" style={styles.tabular}>
                      {voucherDate(data.closedShortAt)}
                    </Text>
                  </View>
                </View>
              ) : null}

              {/* Single primary operational CTA when robots can be dispatched */}
              {data.status === 'CONFIRMED' && dispatchLines.length > 0 ? (
                <View style={styles.primaryCtaWrap}>
                  <Button
                    title={inbound ? 'Dispatch Robots To Put Away' : 'Dispatch Robots To Ship'}
                    icon={Truck}
                    fullWidth
                    onPress={() => {
                      triggerHaptic('tap');
                      const checkedDispatch = dispatchLines.filter(line => checked.includes(line.containerBarcode));
                      const toDispatch = checkedDispatch.length > 0 ? checkedDispatch : dispatchLines;
                      navigate('transport_create', {
                        warehouseId: data.warehouseId,
                        workflow: inbound ? 'inbound' : 'outbound',
                        containers: toDispatch.map(line => line.containerBarcode),
                      });
                    }}
                  />
                </View>
              ) : null}

              {data.status !== 'DRAFT' && actionError ? (
                <Text variant="caption" color="dangerText" accessibilityRole="alert" style={styles.inlineError}>
                  {actionError}
                </Text>
              ) : null}

              <ReceiptSeam />

              <View style={styles.metaSection}>
                {metaRows.map((row, index) => (
                  <React.Fragment key={row.key}>
                    {index > 0 ? <View style={styles.metaDivider} /> : null}
                    <View style={styles.metaRow}>
                      <Text variant="caption" color="textSecondary">
                        {row.label}
                      </Text>
                      <Text
                        variant="caption"
                        color="textPrimary"
                        fontWeight={row.key === 'warehouse' || row.key === 'reference' ? '600' : '500'}
                        selectable={row.selectable}
                        style={[styles.metaValue, row.tabular && styles.tabular]}
                      >
                        {row.value}
                      </Text>
                    </View>
                  </React.Fragment>
                ))}
              </View>
            </View>

            {params?.preparationCopyFailed ? (
              <View style={styles.errorCard}>
                <Text variant="body" color="dangerText">
                  The server draft was created, but preparation could not be copied. Re-enter the products, quantities
                  and units below; do not create another draft.
                </Text>
              </View>
            ) : null}

            {data.status === 'DRAFT' ? (
              <VoucherDraftWorkspace
                key={`${session?.id}:${data.id}:${data.type}`}
                data={data}
                accountId={session?.id || ''}
                writable={canCreateVoucher(session) && !query.isError && !acting}
                preparation={prep}
                onOutboundReadinessChange={setOutboundReady}
              />
            ) : null}

            {/* Block 3: Itemized Container Manifest with Inline Contextual Scan Check */}
            {showContainersCard ? (
              <View style={styles.section}>
                <View style={styles.sectionHeader}>
                  <Text variant="caption" color="textMuted" style={[styles.sectionEyebrow, styles.tabular]}>
                    {t('Containers ({count})', { count: data.lines.length })}
                  </Text>
                  {data.status !== 'CANCELLED' ? (
                    <Pressable
                      onPress={() => {
                        triggerHaptic('tap');
                        setScanning(true);
                      }}
                      hitSlop={7}
                      style={({ pressed }) => [
                        styles.scanCheckChip,
                        checked.length > 0 && styles.scanCheckChipDone,
                        pressed && styles.pressed,
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel={t('Scan Containers To Check')}
                    >
                      <ScanLine
                        size={13}
                        strokeWidth={2.1}
                        color={checked.length > 0 ? colors.successText : colors.primaryText}
                      />
                      <Text
                        variant="caption"
                        fontWeight="600"
                        color={checked.length > 0 ? 'successText' : 'primaryText'}
                        style={styles.tabular}
                      >
                        {checked.length > 0
                          ? t('{done}/{total} checked', { done: checked.length, total: data.lines.length })
                          : t('Scan check')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                <View style={styles.groupedCard}>
                  {/* Packing-Slip Column Header */}
                  <View style={styles.ledgerTableHeader}>
                    <Text mono color="textMuted" style={styles.ledgerColIndex}>
                      #
                    </Text>
                    <Text variant="caption" color="textMuted" style={[styles.ledgerColLabel, styles.flexText]}>
                      Item / Container
                    </Text>
                    <Text variant="caption" color="textMuted" style={styles.ledgerColQty}>
                      Qty
                    </Text>
                  </View>

                  {data.lines.map((line, index) => {
                    const isChecked = checked.includes(line.containerBarcode);
                    const locationText = voucherLineLocation(line, endpointLabelById, locationLabelByCode);
                    const displayLocation = locationText === 'None' ? 'Not on a shelf' : locationText;
                    const fullLocation = displayLocation
                      ? `${t(displayLocation)}${
                          line.currentLevelNo != null ? ` · ${t('Level {level}', { level: line.currentLevelNo })}` : ''
                        }`
                      : null;

                    return (
                      <React.Fragment key={line.id}>
                        {index > 0 ? <View style={styles.containerDivider} /> : null}
                        <Pressable
                          onPress={() => {
                            triggerHaptic('tap');
                            navigate('container_detail', {
                              containerId: line.containerId,
                              barcode: line.containerBarcode,
                            });
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`Open container ${line.containerBarcode} details`}
                          style={({ pressed }) => [styles.containerRow, pressed && styles.rowPressed]}
                        >
                          <View style={styles.lineIndexSlot}>
                            {isChecked ? (
                              <CheckCircle2 size={16} color={colors.success} strokeWidth={2.2} />
                            ) : (
                              <Text mono color="textMuted" style={[styles.lineIndexText, styles.tabular]}>
                                {String(index + 1).padStart(2, '0')}
                              </Text>
                            )}
                          </View>

                          <View style={styles.containerBody}>
                            <View style={styles.containerTop}>
                              <Text variant="code" fontWeight="700" numberOfLines={1} style={styles.containerCode}>
                                {line.containerBarcode}
                              </Text>
                              <StatusPill status={line.containerStatus} size="sm" />
                            </View>

                            <Text variant="bodyMedium" numberOfLines={1} style={styles.productLine}>
                              {line.productName}
                              <Text variant="caption" color="textSecondary" style={styles.tabular}>
                                {` · ${line.productSku}`}
                              </Text>
                            </Text>

                            {fullLocation || line.closedShort ? (
                              <View style={styles.containerFooterRow}>
                                {fullLocation ? (
                                  <View style={styles.locationInline}>
                                    <MapPin size={12.5} color={colors.textSecondary} />
                                    <Text variant="caption" color="textSecondary" numberOfLines={1} style={styles.tabular}>
                                      {fullLocation}
                                    </Text>
                                  </View>
                                ) : null}
                                {line.closedShort ? (
                                  <Text variant="caption" fontWeight="600" color="warningText">
                                    Closed Short
                                  </Text>
                                ) : null}
                              </View>
                            ) : null}
                          </View>

                          {line.contentsQuantity != null ? (
                            <View style={styles.qtyChip}>
                              <Text variant="caption" fontWeight="700" color="textPrimary" style={styles.tabular}>
                                {formatSlipQuantity(line.contentsQuantity)}
                              </Text>
                            </View>
                          ) : null}

                          <CurvedChevronRight size={15} color={colors.textSecondary} />
                        </Pressable>
                      </React.Fragment>
                    );
                  })}

                  {/* Accounting-Style Ledger Totals Footer */}
                  <View style={styles.ledgerTotalsFooter}>
                    <View style={styles.flexCol}>
                      <Text variant="caption" color="textMuted" style={styles.ledgerTotalEyebrow}>
                        Voucher Total
                      </Text>
                      <Text variant="caption" color="textSecondary" style={styles.tabular}>
                        {`${data.lines.length} ${t(data.lines.length === 1 ? 'container' : 'containers')} · ${slipSummary.products} ${t(slipSummary.products === 1 ? 'product' : 'products')}`}
                      </Text>
                    </View>
                    <View style={styles.ledgerTotalRight}>
                      <Text variant="headline" display="bold" style={styles.tabular}>
                        {slipSummary.totalUnitsLabel}
                      </Text>
                      {slipSummary.totalUnitsLabel !== '—' ? (
                        <Text variant="caption" color="textMuted">
                          units
                        </Text>
                      ) : null}
                    </View>
                  </View>
                </View>
              </View>
            ) : null}

            {/* Block 4: Separated Exception Actions (Safe distance from primary Dispatch CTA) */}
            {canCloseShort ? (
              closingShort ? (
                <View style={styles.exceptionCard}>
                  <View style={styles.exceptionHeader}>
                    <AlertTriangle size={16} color={colors.warningText} />
                    <Text variant="bodyMedium" fontWeight="700" color="warningText">
                      Close Voucher Short
                    </Text>
                  </View>
                  <Text variant="caption" color="textSecondary">
                    {t('{count} containers not done will leave this voucher. Containers already done keep their stock.', {
                      count: openLines.length,
                    })}
                  </Text>
                  <TextField
                    accessibilityLabel="Reason for closing short"
                    placeholder="Reason (required)"
                    value={closeReason}
                    onChangeText={setCloseReason}
                    editable={!acting}
                    maxLength={500}
                  />
                  <View style={styles.confirmRow}>
                    <Button
                      title="Keep Open"
                      variant="outline"
                      size="sm"
                      style={styles.flexOne}
                      disabled={acting}
                      onPress={() => {
                        if (Platform.OS !== 'web') {
                          LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                        }
                        setClosingShort(false);
                        setCloseReason('');
                      }}
                    />
                    <Button
                      title="Close Short"
                      variant="danger"
                      size="sm"
                      style={styles.flexOne}
                      loading={acting}
                      disabled={acting || query.isError || !closeReason.trim()}
                      onPress={() => { void closeShort(); }}
                    />
                  </View>
                </View>
              ) : (
                <Pressable
                  disabled={acting || query.isError}
                  onPress={() => {
                    triggerHaptic('tap');
                    if (Platform.OS !== 'web') {
                      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                    }
                    setActionError(null);
                    setClosingShort(true);
                  }}
                  style={({ pressed }) => [
                    styles.exceptionBtn,
                    (acting || query.isError) && styles.disabled,
                    pressed && styles.rowPressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={t('Close Voucher Short')}
                >
                  <Text variant="bodyMedium" fontWeight="600" color="warningText">
                    Close Voucher Short
                  </Text>
                </Pressable>
              )
            ) : null}

            {canCancelDraft ? (
              confirmingCancel ? (
                <View style={styles.dangerCard}>
                  <Text variant="caption" fontWeight="600" color="dangerText">
                    Cancel this draft voucher? Attached containers will be released.
                  </Text>
                  <View style={styles.confirmRow}>
                    <Button
                      title="Keep Draft"
                      variant="outline"
                      size="sm"
                      style={styles.flexOne}
                      disabled={acting}
                      onPress={() => {
                        if (Platform.OS !== 'web') {
                          LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                        }
                        setConfirmingCancel(false);
                      }}
                    />
                    <Button
                      title="Cancel Draft"
                      variant="danger"
                      size="sm"
                      style={styles.flexOne}
                      loading={acting}
                      disabled={acting || query.isError}
                      onPress={() => { void cancelDraft(); }}
                    />
                  </View>
                </View>
              ) : (
                <Pressable
                  disabled={acting || query.isError}
                  onPress={() => {
                    triggerHaptic('tap');
                    if (Platform.OS !== 'web') {
                      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                    }
                    setActionError(null);
                    setConfirmingCancel(true);
                  }}
                  style={({ pressed }) => [
                    styles.exceptionBtn,
                    (acting || query.isError) && styles.disabled,
                    pressed && styles.rowPressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={t('Cancel Draft Voucher')}
                >
                  <Text variant="bodyMedium" fontWeight="600" color="dangerText">
                    Cancel Draft Voucher
                  </Text>
                </Pressable>
              )
            ) : null}
          </ScrollView>

          <Scanner
            visible={scanning}
            continuous
            expect={['CONTAINER']}
            title="Check containers of this voucher"
            manualLabel="Container code"
            placeholder="Scan or type a container code"
            onClose={() => setScanning(false)}
            onScanResult={(_raw, scanned) => {
              const line = data.lines.find(item => item.containerBarcode.toUpperCase() === scanned.code.toUpperCase());
              if (!line) return { ok: false, message: t('Not on this voucher') };
              if (checked.includes(line.containerBarcode)) return { ok: false, message: t('Already checked') };
              setChecked(previous => [...previous, line.containerBarcode]);
              return { ok: true, message: t('On this voucher · {product}', { product: line.productName }) };
            }}
          />

          {data.status === 'DRAFT'
            ? (() => {
                const canAllocateFromPlan = inbound && !data.lines.length && prep.ready && !!prep.value.groups?.length;
                const canAttachOutbound = !inbound && !data.lines.length && prep.ready && selectedIds.length > 0;
                const canConfirmVoucher = !!data.lines.length;
                const allocateProblem = canAllocateFromPlan
                  ? inboundBatchProblem(prep.value.requestedCount, prep.value.groups!)
                  : null;
                return (
                  <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 16) }]}>
                    {actionError ? (
                      <View style={styles.errorCard}>
                        <Text variant="body" color="dangerText" accessibilityRole="alert">
                          {actionError}
                        </Text>
                      </View>
                    ) : null}
                    {hasPendingBatch ? (
                      <>
                        <Text variant="caption" color="warningText">
                          Previous barcode allocation could not be confirmed. Retry the same batch or refresh to load
                          server results.
                        </Text>
                        <View style={styles.confirmRow}>
                          <Button
                            title="Refresh Voucher"
                            variant="outline"
                            style={styles.flexOne}
                            loading={query.isRefetching}
                            disabled={acting}
                            onPress={() => { void query.refetch(); }}
                          />
                          <Button
                            title="Retry Same Batch"
                            style={styles.flexOne}
                            loading={acting}
                            disabled={!canAllocateInboundBatch(session) || !mobileCapabilities.createContainer || acting}
                            onPress={() => { void allocateBatch(); }}
                          />
                        </View>
                      </>
                    ) : canAllocateFromPlan ? (
                      (() => {
                        const problemIndex = allocateProblem?.groupKey
                          ? (prep.value.groups ?? []).findIndex(group => group.key === allocateProblem.groupKey)
                          : -1;
                        const problemText = allocateProblem
                          ? problemIndex < 0
                            ? t(allocateProblem.message)
                            : t('Group {group}: {message}', {
                                group: problemIndex + 1,
                                message: t(allocateProblem.message),
                              })
                          : null;
                        return (
                          <>
                            <Text variant="caption" color={problemText ? 'warningText' : 'textSecondary'}>
                              {problemText ??
                                'Allocate server container barcodes for this batch before confirming inbound stock.'}
                            </Text>
                            <Button
                              title="Allocate Container Barcodes"
                              fullWidth
                              loading={acting}
                              disabled={
                                !canAllocateInboundBatch(session) ||
                                !mobileCapabilities.createContainer ||
                                acting ||
                                query.isError ||
                                !!allocateProblem
                              }
                              onPress={() => { void allocateBatch(); }}
                            />
                          </>
                        );
                      })()
                    ) : canAttachOutbound ? (
                      <>
                        <Text variant="caption" color="textSecondary">
                          Save the selected outbound containers to the server before confirming.
                        </Text>
                        <Button
                          title="Save Selected Containers"
                          fullWidth
                          loading={acting}
                          disabled={!canCreateVoucher(session) || !outboundReady || acting || query.isError}
                          onPress={() => { void attachOutboundLines(); }}
                        />
                      </>
                    ) : canConfirmVoucher ? (
                      <>
                        {!mobileCapabilities.confirmStockVoucher ? (
                          <Text variant="caption" color="textSecondary">
                            {inbound
                              ? 'Awaiting server barcode allocation and inbound confirmation.'
                              : 'Awaiting server container lines and outbound confirmation.'}
                          </Text>
                        ) : null}
                        <Button
                          title={inbound ? 'Confirm Inbound Voucher' : 'Confirm Outbound Voucher'}
                          fullWidth
                          loading={acting}
                          disabled={!canCreateVoucher(session) || !mobileCapabilities.confirmStockVoucher || acting || query.isError}
                          onPress={() => { void confirmVoucher(); }}
                        />
                      </>
                    ) : (
                      <>
                        <Text variant="caption" color="textSecondary">
                          {inbound
                            ? 'Allocate container barcodes on the server before confirming inbound stock.'
                            : 'Select containers on shelves before confirming the outbound voucher.'}
                        </Text>
                        <Button
                          title={inbound ? 'Confirm Inbound Voucher' : 'Confirm Outbound Voucher'}
                          fullWidth
                          disabled
                          onPress={() => {}}
                        />
                      </>
                    )}
                  </View>
                );
              })()
            : null}
        </KeyboardAvoidingView>
      )}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
    },
    flexOne: {
      flex: 1,
    },
    flexCol: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    flexText: {
      flex: 1,
      minWidth: 0,
    },
    tabular: {
      fontVariant: ['tabular-nums'],
    },
    pressed: {
      opacity: 0.78,
    },
    rowPressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    disabled: {
      opacity: 0.5,
    },
    content: {
      padding: 16,
      gap: 16,
      flexGrow: 1,
    },
    state: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 12,
      padding: 24,
    },
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      padding: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.warningBorder,
    },
    errorCard: {
      padding: 14,
      gap: 10,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.warningBorder,
    },
    heroCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    slipAccentBar: {
      height: 3,
      width: '100%',
    },
    slipMastheadBand: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: 16,
      paddingVertical: 12,
      backgroundColor: colors.surfaceSubtle,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    heroTop: {
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 12,
      gap: 12,
    },
    slipTypeCluster: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 9,
      flex: 1,
      minWidth: 0,
    },
    slipDirIcon: {
      width: 30,
      height: 30,
      borderRadius: radii.sm,
      borderCurve: 'continuous',
      borderWidth: 1,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    slipBrandMicro: {
      fontSize: 9.5,
      lineHeight: 12,
      fontWeight: '700',
      letterSpacing: 1.05,
    },
    slipTypeEyebrow: {
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.65,
      textTransform: 'uppercase',
    },
    slipCodeBlock: {
      gap: 2,
    },
    slipCodeDisplay: {
      fontSize: 22,
      lineHeight: 27,
      letterSpacing: -0.4,
    },
    inlineBarcodeStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 9,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: '#ffffff',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.14)' : colors.border,
    },
    inlineBarcodeWrap: {
      flex: 1,
      alignItems: 'flex-start',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    qrTogglePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: radii.pill,
      backgroundColor: '#f1f5f9',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(15, 23, 42, 0.12)',
      flexShrink: 0,
    },
    qrToggleLabel: {
      color: '#111827',
    },
    codeExpandedInline: {
      gap: 10,
      padding: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.03)' : colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    progressBand: {
      gap: 7,
    },
    progressHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    progressPctText: {
      fontSize: 12,
      fontWeight: '700',
    },
    completedRibbon: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 9,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.successBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.successBorder,
    },
    closedShortBanner: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 9,
      marginHorizontal: 16,
      marginBottom: 14,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.warningBg,
      borderWidth: 1,
      borderColor: colors.warningBorder,
    },
    primaryCtaWrap: {
      paddingHorizontal: 16,
      paddingBottom: 14,
    },
    inlineError: {
      paddingHorizontal: 16,
      paddingBottom: 12,
    },
    metaSection: {
      paddingBottom: 4,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 14,
      paddingHorizontal: 16,
      paddingVertical: 11,
    },
    metaDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 16,
    },
    metaValue: {
      flexShrink: 1,
      textAlign: 'right',
    },
    groupedCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    accordionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 56,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    codeExpanded: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingHorizontal: 16,
      paddingTop: 16,
      paddingBottom: 16,
      alignItems: 'center',
      gap: 12,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.02)' : colors.surfaceSubtle,
    },
    codeTicket: {
      width: '100%',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 16,
      paddingHorizontal: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: '#ffffff',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.14)' : colors.border,
    },
    ticketHeaderBrand: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 1.1,
      textTransform: 'uppercase',
      color: '#6b7280',
    },
    ticketCode: {
      color: '#111827',
      fontWeight: '700',
      letterSpacing: 0.4,
    },
    section: {
      gap: 8,
    },
    sectionEyebrow: {
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 4,
      gap: 10,
    },
    scanCheckChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      minHeight: 30,
      paddingHorizontal: 10,
      borderRadius: radii.pill,
      backgroundColor: colors.primaryLight,
      borderWidth: 1,
      borderColor: colors.primaryBorder,
    },
    scanCheckChipDone: {
      backgroundColor: colors.successBg,
      borderColor: colors.successBorder,
    },
    ledgerTableHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 8,
      backgroundColor: colors.surfaceSubtle,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    ledgerColIndex: {
      width: 22,
      textAlign: 'center',
      fontSize: 10,
      fontWeight: '700',
    },
    ledgerColLabel: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    ledgerColQty: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
      marginRight: 25,
    },
    ledgerTotalsFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      backgroundColor: colors.surfaceSubtle,
      borderTopWidth: 1,
      borderTopColor: colors.borderStrong,
    },
    ledgerTotalEyebrow: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    ledgerTotalRight: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: 4,
    },
    containerDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 44,
    },
    containerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 13,
    },
    lineIndexSlot: {
      width: 22,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    lineIndexText: {
      fontSize: 11.5,
      fontWeight: '600',
    },
    qtyChip: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: radii.sm,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      flexShrink: 0,
    },
    containerBody: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    containerTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    containerCode: {
      fontSize: 14,
      lineHeight: 19,
      fontVariant: ['tabular-nums'],
    },
    productLine: {
      fontWeight: '500',
    },
    containerFooterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    locationInline: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      flex: 1,
      minWidth: 0,
    },
    exceptionCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.warningBorder,
      padding: 14,
      gap: 10,
      ...shadows.sm,
    },
    exceptionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    dangerCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.dangerBorder,
      padding: 14,
      gap: 10,
      ...shadows.sm,
    },
    confirmRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    exceptionBtn: {
      width: '100%',
      minHeight: 46,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      ...shadows.sm,
    },
    footer: {
      padding: 16,
      gap: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: colors.surface,
    },
  });
