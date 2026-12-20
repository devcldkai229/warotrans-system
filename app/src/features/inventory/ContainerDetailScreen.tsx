import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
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
import {
  AlertTriangle,
  ArrowUpRight,
  Box,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  MapPin,
  PackageCheck,
  Printer,
  QrCode,
  ScanLine,
  Truck,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { ApiError, getUserErrorMessage } from '../../shared/api/client';
import { getJobDetail, listJobSummaries } from '../../shared/api/executionApi';
import { listInspectionCases } from '../../shared/api/inspectionApi';
import { getOperatingContext } from '../../shared/api/operatingContextApi';
import {
  getContainer,
  getContainerByBarcode,
  listContainers,
  listStorageLocations,
  recoverContainer,
} from '../../shared/api/warehouseApi';
import { toast } from '../../shared/context/ToastContext';
import { t } from '../../shared/i18n';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { Code128View, QrCodeView } from '../../shared/scan/CodeViews';
import { containerLabels, printLabels } from '../../shared/scan/printLabels';
import { qrPayload } from '../../shared/scan/scanCodes';
import { Scanner } from '../../shared/scan/Scanner';
import { containerTasks, type ContainerTask } from '../../shared/scan/scanRouter';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import {
  Button,
  CurvedChevronRight,
  EmptyState,
  ScreenHeader,
  StatusPill,
  Text,
} from '../../shared/ui';
import { LivePulseDot, RotatingChevron } from '../../shared/motion';
import { triggerHaptic } from '../../shared/utils/haptics';
import { InspectionSheet } from '../scan/ScanScreen';
import {
  canMoveContainer,
  canRecoverContainer,
  formatContainerLocation,
  matchesRecordedShelf,
} from './containerDetailData';
import { ContainerLifecycleRail } from './ContainerLifecycleRail';
import { voucherDate } from './stockVoucherData';

export function ContainerDetailScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const { params, goBack, navigate, replace } = useNavigation();
  const insets = useSafeAreaInsets();
  const client = useQueryClient();
  const places = usePlaceDirectory();

  const containerId = typeof params?.containerId === 'string' ? params.containerId.trim() : '';
  const paramBarcode = typeof params?.barcode === 'string'
    ? params.barcode.trim()
    : typeof params?.container === 'string'
      ? params.container.trim()
      : '';
  const allowed = sessionIs(session, ROLES.everyone);

  const [showCode, setShowCode] = useState(false);
  const [shelfScan, setShelfScan] = useState(false);
  const [shelfCheck, setShelfCheck] = useState<{ scanned: string; ok: boolean } | null>(null);
  const [showRecoverPicker, setShowRecoverPicker] = useState(false);
  const [recoveringLocationId, setRecoveringLocationId] = useState<string | null>(null);
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const [inspect, setInspect] = useState<ContainerTask | null>(null);
  const mountedRef = useRef(true);
  const recovering = recoveringLocationId !== null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const query = useQuery({
    queryKey: ['container-detail', session?.id, containerId, paramBarcode],
    queryFn: () => (paramBarcode ? getContainerByBarcode(paramBarcode) : getContainer(containerId)),
    enabled: allowed && Boolean(paramBarcode || containerId),
    staleTime: 0,
    refetchInterval: (q) =>
      q.state.data && ['ISSUED', 'OUT_OF_SERVICE'].includes(q.state.data.status) ? false : 15_000,
    retry: false,
  });

  const denied = query.error instanceof ApiError && [401, 403].includes(query.error.status);
  const rawContainer = allowed && !denied ? query.data : undefined;

  const contextQuery = useQuery({
    queryKey: [
      'container-detail-context',
      session?.id,
      rawContainer?.id,
      rawContainer?.barcode,
      rawContainer?.status,
      rawContainer?.updatedAt,
    ],
    enabled: allowed && !!rawContainer,
    staleTime: 10_000,
    retry: false,
    queryFn: async () => {
      const current = rawContainer!;
      const canHaveRunningTasks = !['ISSUED', 'OUT_OF_SERVICE', 'EMPTY'].includes(current.status);
      const [operating, runningJobs] = await Promise.all([
        client
          .ensureQueryData({
            queryKey: ['operating-context'],
            queryFn: () => getOperatingContext(),
            staleTime: 30_000,
          })
          .catch(() => null),
        canHaveRunningTasks
          ? (() => {
              const jobsState = client.getQueryState<Awaited<ReturnType<typeof getJobDetail>>[]>(['jobs', session?.id]);
              const freshCache =
                Array.isArray(jobsState?.data)
                && !jobsState.isInvalidated
                && Date.now() - jobsState.dataUpdatedAt < 10_000;
              if (freshCache) {
                return Promise.resolve(jobsState.data!.filter((j) => j.status === 'RUNNING'));
              }
              return listJobSummaries({ status: 'RUNNING', take: 20 })
                .then(async (page) => {
                  const details: Awaited<ReturnType<typeof getJobDetail>>[] = [];
                  for (let i = 0; i < page.items.length; i += 5) {
                    const batch = await Promise.all(
                      page.items.slice(i, i + 5).map((item) => getJobDetail(item.id)),
                    );
                    details.push(...batch);
                  }
                  return details;
                })
                .catch(() => []);
            })()
          : Promise.resolve([]),
      ]);
      const warehouseId = operating?.warehouse.id || '';
      const listHit = warehouseId
        ? await listContainers({ warehouseId, search: current.barcode, eligibleOnly: false, take: 10 })
            .then(page => page.items.find(
              item => item.id === current.id || item.barcode.toUpperCase() === current.barcode.toUpperCase(),
            ) ?? null)
            .catch(() => null)
        : null;
      return {
        warehouseId,
        voucher: listHit?.voucher ?? null,
        inActiveTransport: listHit?.inActiveTransport ?? false,
        listEndpointId: listHit?.currentEndpointId ?? null,
        listEndpointCode: listHit?.currentEndpointCode ?? null,
        tasks: containerTasks(runningJobs, current.id),
      };
    },
  });

  const container = useMemo(() => {
    if (!rawContainer) return undefined;
    const ctx = contextQuery.data;
    return {
      ...rawContainer,
      currentEndpointId: rawContainer.currentEndpointId ?? ctx?.listEndpointId ?? null,
      currentEndpointCode: rawContainer.currentEndpointCode ?? ctx?.listEndpointCode ?? null,
      voucher: rawContainer.voucher ?? ctx?.voucher ?? null,
      inActiveTransport: rawContainer.inActiveTransport ?? ctx?.inActiveTransport ?? false,
    };
  }, [rawContainer, contextQuery.data]);

  const warehouseId = contextQuery.data?.warehouseId ?? '';
  const tasks = contextQuery.data?.tasks ?? [];
  const contextReady = contextQuery.isFetched || !contextQuery.isPending;
  const canOperate = sessionIs(session, ROLES.adminOrStaff);
  const canRecover = !!container && contextReady && canRecoverContainer(container, canOperate);
  const canMove = !!container && contextReady && canMoveContainer(container, canOperate);

  const recoverLocationsQuery = useQuery({
    queryKey: ['recover-locations', warehouseId],
    queryFn: () => listStorageLocations({ warehouseId, activeOnly: true }),
    enabled: Boolean(warehouseId) && canRecover,
  });

  const inspectionCase = useQuery({
    queryKey: ['inspection-cases', 'container', container?.id],
    queryFn: ({ signal }) => listInspectionCases({ status: 'OPEN', containerId: container!.id, take: 1 }, signal),
    enabled: container?.status === 'HOLD' && canOperate,
  }).data?.items[0];

  const locationInfo = useMemo(
    () => (container ? formatContainerLocation(container, places) : null),
    [container, places],
  );
  const hasRecordedLocation = Boolean(locationInfo?.isOnShelf || container?.currentEndpointId);

  const handlePrint = async () => {
    if (!container) return;
    try {
      await printLabels(
        containerLabels([container.barcode], container.productName, container.productSku),
        container.barcode,
      );
    } catch {
      toast.error(t('Could not open the print dialog.'));
    }
  };

  const handleRecover = async (storageLocationId: string) => {
    if (!container || recovering) return;
    setRecoveringLocationId(storageLocationId);
    setRecoverError(null);
    try {
      await recoverContainer(container.id, { storageLocationId, levelNo: 1 });
      if (!mountedRef.current) return;
      triggerHaptic('success');
      toast.success(t('Container location updated.'));
      setShowRecoverPicker(false);
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inventory-stock'] });
      void client.invalidateQueries({ queryKey: ['stock-vouchers'] });
      void client.invalidateQueries({ queryKey: ['stock-voucher'] });
      void client.invalidateQueries({ queryKey: ['outbound-voucher-preview'] });
      await Promise.all([query.refetch(), contextQuery.refetch()]);
    } catch (failure) {
      if (!mountedRef.current) return;
      triggerHaptic('error');
      setRecoverError(getUserErrorMessage(failure, 'The container could not be recovered.'));
    } finally {
      if (mountedRef.current) setRecoveringLocationId(null);
    }
  };

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title="Container Details"
        subtitle={container?.barcode || paramBarcode || undefined}
        canGoBack
        onBack={goBack}
        rightAction={container ? <StatusPill status={container.status} /> : undefined}
      />

      {!allowed || (!paramBarcode && !containerId) ? (
        <EmptyState
          icon={Box}
          title={!allowed ? 'Container Access Unavailable' : 'No Container Selected'}
        />
      ) : !container ? (
        query.isPending ? (
          <View style={styles.state}>
            <ActivityIndicator color={colors.textPrimary} />
            <Text variant="body" color="textSecondary">Loading Container…</Text>
          </View>
        ) : (
          <EmptyState
            icon={Box}
            title="Container Unavailable"
            message={getUserErrorMessage(query.error, 'This container could not be loaded.')}
            actionTitle="Retry"
            onAction={() => { void query.refetch(); }}
          />
        )
      ) : (
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 16) + 20 }]}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              refreshing={query.isRefetching || contextQuery.isRefetching}
              onRefresh={() => {
                void query.refetch();
                void contextQuery.refetch();
              }}
              tintColor={colors.textPrimary}
            />
          }
        >
          {query.isError ? (
            <View style={styles.errorBanner}>
              <Text variant="caption" color="dangerText" style={styles.flexText}>
                Could not refresh. Showing the last loaded container.
              </Text>
              <Button title="Retry" variant="outline" size="sm" onPress={() => { void query.refetch(); }} />
            </View>
          ) : null}

          {/* Priority 0: Waiting job tasks surfaced at top for 1-tap confirmation */}
          {canOperate && tasks.length > 0 ? (
            <View style={styles.priorityCard}>
              <View style={styles.priorityHeader}>
                <LivePulseDot color={colors.primary} size={7} />
                <Text variant="caption" fontWeight="700" color="primaryText">
                  Action Required
                </Text>
              </View>
              <View style={styles.priorityActions}>
                {tasks.map(task => (
                  task.operation === 'INSPECTION_CONFIRM' ? (
                    <Button
                      key={task.stepId}
                      title={t('Inspect ({job})', { job: task.jobNo })}
                      icon={ClipboardCheck}
                      fullWidth
                      onPress={() => setInspect(task)}
                    />
                  ) : (
                    <Button
                      key={task.stepId}
                      title={
                        task.operation === 'PICKUP_CONFIRM'
                          ? t('Confirm loading ({job})', { job: task.jobNo })
                          : t('Confirm unloading ({job})', { job: task.jobNo })
                      }
                      icon={task.operation === 'PICKUP_CONFIRM' ? Truck : PackageCheck}
                      fullWidth
                      onPress={() => navigate('job_detail', { jobId: task.jobId, modal: 'verify' })}
                    />
                  )
                ))}
              </View>
            </View>
          ) : null}

          {inspectionCase ? (
            <View style={styles.recoverCard}>
              <Text variant="caption" color="textSecondary">
                This package failed the quality inspection and is held there.
              </Text>
              <Button
                title="Deal with it"
                size="sm"
                onPress={() => navigate('inspection_case', { caseId: inspectionCase.id })}
              />
            </View>
          ) : null}

          {/* Priority 0b: Recovery banner when container is lost/held */}
          {canRecover ? (
            <View style={styles.recoverCard}>
              <View style={styles.recoverHeader}>
                <AlertTriangle size={16} color={colors.warningText} />
                <Text variant="bodyMedium" fontWeight="700" color="warningText">
                  Recover Container
                </Text>
              </View>
              <Text variant="caption" color="textSecondary">
                This container lost its place. Which shelf is it on now?
              </Text>
              {recoverError ? (
                <Text variant="caption" color="dangerText" accessibilityRole="alert">
                  {recoverError}
                </Text>
              ) : null}
              {!showRecoverPicker ? (
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    if (Platform.OS !== 'web') {
                      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                    }
                    setRecoverError(null);
                    setShowRecoverPicker(true);
                  }}
                  style={({ pressed }) => [styles.recoverTrigger, pressed && styles.pressed]}
                  accessibilityRole="button"
                >
                  <Text variant="caption" fontWeight="600" color="textPrimary">
                    Choose Current Shelf
                  </Text>
                  <CurvedChevronRight size={14} color={colors.textPrimary} />
                </Pressable>
              ) : (
                <View style={styles.recoverList}>
                  {recoverLocationsQuery.isPending ? (
                    <ActivityIndicator color={colors.textPrimary} />
                  ) : recoverLocationsQuery.isError ? (
                    <EmptyState
                      compact
                      tone="danger"
                      title="Shelves Unavailable"
                      message={getUserErrorMessage(recoverLocationsQuery.error, 'Could not load active shelves.')}
                      actionTitle="Retry"
                      onAction={() => { void recoverLocationsQuery.refetch(); }}
                    />
                  ) : (recoverLocationsQuery.data?.items ?? []).filter(location => location.isActive).length === 0 ? (
                    <Text variant="caption" color="textSecondary">
                      No active shelves are configured in this warehouse.
                    </Text>
                  ) : (
                    (recoverLocationsQuery.data?.items ?? [])
                      .filter(location => location.isActive)
                      .map(location => (
                        <Button
                          key={location.id}
                          title={`${location.code} · ${location.name}`}
                          variant="secondary"
                          size="sm"
                          disabled={recovering}
                          loading={recoveringLocationId === location.id}
                          onPress={() => { void handleRecover(location.id); }}
                        />
                      ))
                  )}
                </View>
              )}
            </View>
          ) : null}

          {/* Block 1: Asset Digital Twin Passport Card */}
          <View style={styles.heroCard}>
            <View
              style={[
                styles.passportAccentBar,
                {
                  backgroundColor:
                    container.status === 'STORED' || container.status === 'ISSUED'
                      ? colors.success
                      : container.status === 'IN_TRANSIT' || container.status === 'RESERVED' || container.inActiveTransport
                        ? colors.primary
                        : container.status === 'HOLD'
                          ? colors.warning
                          : container.status === 'OUT_OF_SERVICE'
                            ? colors.danger
                            : colors.borderStrong,
                },
              ]}
            />

            <View style={styles.heroTop}>
              <View style={styles.flexCol}>
                <Text variant="caption" color="textMuted" style={styles.passportEyebrow}>
                  Container Passport
                </Text>
                <Text
                  display="bold"
                  selectable
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.82}
                  style={[styles.passportCode, styles.tabular]}
                >
                  {container.barcode}
                </Text>
                <Text variant="bodyMedium" fontWeight="600" numberOfLines={2} style={styles.productTitle}>
                  {container.productName}
                </Text>
                <Text variant="code" color="textSecondary" numberOfLines={1} style={styles.skuText}>
                  {container.productSku}
                </Text>
              </View>
              <View style={styles.qtyBadge}>
                <Text variant="caption" color="textMuted" style={styles.qtyLabel}>
                  QTY
                </Text>
                <Text variant="headline" display="bold" style={styles.qtyValue}>
                  {container.contentsQuantity != null ? String(container.contentsQuantity) : '—'}
                </Text>
              </View>
            </View>

            <View style={styles.passportBody}>
              <ContainerLifecycleRail
                status={container.status}
                inActiveTransport={container.inActiveTransport}
                hasLocation={hasRecordedLocation}
                voucherType={container.voucher?.type ?? null}
              />

              {container.inActiveTransport ? (
                <View style={styles.transportStrip}>
                  <LivePulseDot color={colors.info} size={7} />
                  <Truck size={15} color={colors.infoText} />
                  <Text variant="caption" fontWeight="600" color="infoText" style={styles.flexText}>
                    In Active Transport
                  </Text>
                </View>
              ) : null}

              <View style={styles.locationWell}>
                <MapPin
                  size={16}
                  color={hasRecordedLocation ? colors.textPrimary : colors.textMuted}
                  strokeWidth={2}
                />
                <View style={styles.flexCol}>
                  <Text
                    variant="bodyMedium"
                    fontWeight={hasRecordedLocation ? '600' : '500'}
                    color={hasRecordedLocation ? 'textPrimary' : 'textMuted'}
                    numberOfLines={1}
                  >
                    {locationInfo?.primary}
                  </Text>
                  {(locationInfo?.shelfCode && locationInfo.shelfCode !== locationInfo.primary) ||
                  locationInfo?.areas.length ? (
                    <Text variant="caption" color="textSecondary" numberOfLines={1}>
                      {[
                        locationInfo?.shelfCode && locationInfo.shelfCode !== locationInfo.primary
                          ? locationInfo.shelfCode
                          : null,
                        locationInfo?.areas.length
                          ? locationInfo.areas.map(area => area.name).join(' · ')
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  ) : null}
                </View>
                {locationInfo?.isOnShelf ? (
                  <Pressable
                    onPress={() => {
                      triggerHaptic('tap');
                      setShelfCheck(null);
                      setShelfScan(true);
                    }}
                    style={({ pressed }) => [styles.checkShelfChip, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel="Check shelf"
                  >
                    <ScanLine size={13} color={colors.primaryText} strokeWidth={2.1} />
                    <Text variant="caption" fontWeight="600" color="primaryText">
                      Check shelf
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {shelfCheck ? (
                <View style={[styles.checkBanner, shelfCheck.ok ? styles.checkOk : styles.checkBad]}>
                  {shelfCheck.ok
                    ? <CheckCircle2 size={15} color={colors.successText} />
                    : <AlertTriangle size={15} color={colors.dangerText} />}
                  <Text
                    variant="caption"
                    fontWeight="600"
                    color={shelfCheck.ok ? 'successText' : 'dangerText'}
                    style={styles.flexText}
                  >
                    {shelfCheck.ok
                      ? t('Matches {shelf}', { shelf: shelfCheck.scanned })
                      : t('Scanned {scanned}, recorded {recorded}', {
                          scanned: shelfCheck.scanned,
                          recorded: container.currentStorageLocationCode || t('Not on a shelf'),
                        })}
                  </Text>
                </View>
              ) : null}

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
                accessibilityLabel={t(showCode ? 'Hide label code' : 'Show label code')}
              >
                <View style={styles.inlineBarcodeWrap}>
                  <Code128View value={container.barcode} width={186} height={28} />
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
                      WAROTRANS · CONTAINER LABEL
                    </Text>
                    <QrCodeView value={qrPayload('CONTAINER', container.barcode)} size={160} />
                    <Text variant="code" selectable style={styles.ticketCode}>
                      {container.barcode}
                    </Text>
                  </View>
                  <Button
                    title="Print Label"
                    icon={Printer}
                    variant="secondary"
                    fullWidth
                    onPress={() => {
                      void handlePrint();
                    }}
                  />
                </View>
              ) : null}
            </View>

            <View style={styles.metaSection}>
              <View style={styles.metaRow}>
                <Text variant="caption" color="textSecondary">Supplier Package</Text>
                <Text
                  variant="caption"
                  color={container.supplierPackageBarcode ? 'textPrimary' : 'textMuted'}
                  fontWeight={container.supplierPackageBarcode ? '600' : '400'}
                  selectable={!!container.supplierPackageBarcode}
                  style={styles.metaValue}
                >
                  {container.supplierPackageBarcode || '—'}
                </Text>
              </View>
              {container.createdAt ? (
                <>
                  <View style={styles.metaDivider} />
                  <View style={styles.metaRow}>
                    <Text variant="caption" color="textSecondary">Created</Text>
                    <Text variant="caption" color="textPrimary" style={[styles.metaValue, styles.tabular]}>
                      {voucherDate(container.createdAt)}
                    </Text>
                  </View>
                </>
              ) : null}
              {container.updatedAt ? (
                <>
                  <View style={styles.metaDivider} />
                  <View style={styles.metaRow}>
                    <Text variant="caption" color="textSecondary">Last Updated</Text>
                    <Text variant="caption" color="textPrimary" style={[styles.metaValue, styles.tabular]}>
                      {voucherDate(container.updatedAt)}
                    </Text>
                  </View>
                </>
              ) : null}
            </View>
          </View>

          {/* Block 2: Linked Stock Voucher (shown only when attached) */}
          {container.voucher ? (
            <View style={styles.section}>
              <Text variant="caption" color="textMuted" style={styles.sectionEyebrow}>
                Linked Voucher
              </Text>
              <View style={styles.groupedCard}>
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    navigate('stock_voucher_detail', { voucherId: container.voucher!.id });
                  }}
                  style={({ pressed }) => [styles.groupRow, pressed && styles.rowPressed]}
                  accessibilityRole="button"
                  accessibilityLabel={`Open voucher ${container.voucher.code}`}
                >
                  <View style={styles.voucherIconWell}>
                    <FileText size={17} color={colors.textSecondary} strokeWidth={1.9} />
                  </View>
                  <View style={styles.flexCol}>
                    <View style={styles.voucherCodeRow}>
                      <Text variant="code" fontWeight="700" numberOfLines={1} style={styles.voucherCode}>
                        {container.voucher.code}
                      </Text>
                      <StatusPill status={container.voucher.status} size="sm" />
                    </View>
                    <Text variant="caption" color="textSecondary" numberOfLines={1} style={styles.tabular}>
                      {container.voucher.type === 'INBOUND' ? t('Inbound Voucher') : t('Outbound Voucher')}
                      {` · ${voucherDate(container.voucher.createdAt)}`}
                    </Text>
                  </View>
                  <CurvedChevronRight size={15} color={colors.textSecondary} />
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* Block 3: Clean Bottom Actions */}
          <View style={styles.bottomActions}>
            {canMove ? (
              <Button
                title="Move To Another Shelf"
                icon={ArrowUpRight}
                variant="primary"
                fullWidth
                onPress={() => {
                  triggerHaptic('tap');
                  navigate('transport_create', {
                    workflow: 'INTERNAL_RELOCATION',
                    containers: [container.barcode],
                  });
                }}
              />
            ) : null}

            <Button
              title="Scan Another Code"
              icon={ScanLine}
              variant="secondary"
              fullWidth
              onPress={() => {
                triggerHaptic('tap');
                replace('scanner');
              }}
            />
          </View>
        </ScrollView>
      )}

      {container ? (
        <Scanner
          visible={shelfScan}
          expect={['LOCATION']}
          title="Scan the shelf label"
          manualLabel="Shelf code"
          placeholder="Scan or type the shelf code"
          onClose={() => setShelfScan(false)}
          onScanResult={(_raw, scanned) => {
            setShelfScan(false);
            const result = matchesRecordedShelf(
              container.currentStorageLocationCode,
              scanned.code,
              places.locations,
            );
            triggerHaptic(result.ok ? 'success' : 'error');
            setShelfCheck({ scanned: result.scannedLabel, ok: result.ok });
          }}
        />
      ) : null}

      {inspect && container ? (
        <InspectionSheet
          task={inspect}
          container={container}
          onClose={() => setInspect(null)}
          onDone={() => {
            setInspect(null);
            void client.invalidateQueries({ queryKey: ['jobs'] });
            void client.invalidateQueries({ queryKey: ['inventory-containers'] });
            void client.invalidateQueries({ queryKey: ['inventory-stock'] });
            void client.invalidateQueries({ queryKey: ['stock-vouchers'] });
            void query.refetch();
            void contextQuery.refetch();
          }}
        />
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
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
    rowPressedDark: {
      backgroundColor: colors.surfaceMuted,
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
    priorityCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.primaryBorder,
      padding: 14,
      gap: 10,
      ...shadows.sm,
    },
    priorityHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
    },
    priorityDot: {
      width: 7,
      height: 7,
      borderRadius: radii.full,
      backgroundColor: colors.primary,
    },
    priorityActions: {
      gap: 8,
    },
    recoverCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.warningBorder,
      padding: 14,
      gap: 10,
      ...shadows.sm,
    },
    recoverHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    recoverTrigger: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 44,
      paddingHorizontal: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
    },
    recoverList: {
      gap: 8,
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
    passportAccentBar: {
      height: 3,
      width: '100%',
    },
    heroTop: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 12,
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 12,
    },
    passportEyebrow: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    passportCode: {
      fontSize: 21,
      lineHeight: 26,
      letterSpacing: -0.35,
      marginTop: 1,
    },
    productTitle: {
      marginTop: 4,
    },
    skuText: {
      marginTop: 1,
    },
    passportBody: {
      paddingHorizontal: 16,
      paddingBottom: 14,
      gap: 10,
    },
    qtyBadge: {
      minWidth: 54,
      paddingHorizontal: 11,
      paddingVertical: 7,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 1,
    },
    qtyLabel: {
      fontSize: 9.5,
      lineHeight: 11,
      fontWeight: '700',
      letterSpacing: 0.6,
    },
    qtyValue: {
      fontSize: 16,
      lineHeight: 20,
      fontVariant: ['tabular-nums'],
    },
    transportStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingHorizontal: 12,
      paddingVertical: 9,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.infoBg,
      borderWidth: 1,
      borderColor: colors.infoBorder,
    },
    locationWell: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 11,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
    },
    checkShelfChip: {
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
    checkBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 9,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      borderWidth: 1,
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
    ticketHeaderBrand: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 1.1,
      textTransform: 'uppercase',
      color: '#6b7280',
    },
    checkOk: {
      backgroundColor: colors.successBg,
      borderColor: colors.successBorder,
    },
    checkBad: {
      backgroundColor: colors.dangerBg,
      borderColor: colors.dangerBorder,
    },
    metaSection: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 11,
    },
    metaDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
      marginLeft: 16,
    },
    metaValue: {
      flexShrink: 1,
      textAlign: 'right',
    },
    section: {
      gap: 8,
    },
    sectionEyebrow: {
      paddingHorizontal: 4,
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    voucherIconWell: {
      width: 36,
      height: 36,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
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
    groupRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 56,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    insetDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
      marginLeft: 46,
    },
    voucherCodeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    voucherCode: {
      flexShrink: 1,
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
    ticketCode: {
      color: '#111827',
      fontWeight: '700',
      letterSpacing: 0.4,
    },
    printBtn: {
      width: '100%',
      minHeight: 44,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
    },
    bottomActions: {
      gap: 10,
    },
    scanAnotherBtn: {
      width: '100%',
      minHeight: 46,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      ...shadows.sm,
    },
  });
