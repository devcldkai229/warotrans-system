import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Hand, MapPin, ScanLine, Truck, X } from 'lucide-react-native';
import {
  deliverCancelledCargo, getCancellation, getRecoveryPoints, getUserErrorMessage, handOverCancelledCargo, listStorageLocations,
  requestManualCargoHandover, sendCancelledCargoToRecovery,
  type CancellationAction, type CancellationItem,
} from '../../shared/api';
import { toast } from '../../shared/context/ToastContext';
import { localizeServerMessage, t } from '../../shared/i18n';
import { Scanner, type ScanFeedback } from '../../shared/scan/Scanner';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { useModalSlot } from '../../shared/ui/useModalSlot';
import { Button, SharpMinus, SharpPlus, StatusPill, Text } from '../../shared/ui';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { typography } from '../../shared/theme/typography';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useAuth } from '../auth/authContext';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { formatDispatchErrorMessage, humanizeEndpointCode } from '../jobs/jobData';
import {
  BLOCKED_ACTION_TEXT, CANCELLATION_STAGE_TEXT, CANCELLATION_STATUS_TEXT, cancellationTone, cargoStillOnRobot, formatDestinationNote, isCancellationActive,
  matchScannedContainer, openActions, robotNextStep,
} from './cancellationData';

interface CancellationCardProps {
  requestId: string;
  requestStatus: string;
  warehouseId: string;
  hasCancelledDetails?: boolean;
  /** Pause GET /cancellation while a cancel POST is in flight so it does not race the server's refresh write. */
  paused?: boolean;
  onChanged: () => void;
}

/**
 * TRN-03 Cancellation Progress, one block per robot: where it is, where the destination policy sends it, and the next
 * steps the server leaves open (continue delivery, send to a recovery point, ask for a manual handover, unload by scan).
 */
export function CancellationCard({
  requestId,
  requestStatus,
  warehouseId,
  hasCancelledDetails = false,
  paused = false,
  onChanged,
}: CancellationCardProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const canRecover = sessionIs(session, ROLES.adminOrStaff);
  const canOperateJobs = sessionIs(session, ROLES.adminOrStaff);
  const queryClient = useQueryClient();
  const key = ['transport-request-cancellation', requestId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => getCancellation(requestId),
    enabled:
      !paused &&
      (['CANCELLING', 'CANCELLED', 'PARTIALLY_COMPLETED'].includes(requestStatus) || hasCancelledDetails),
    refetchInterval: q => (!paused && isCancellationActive(q.state.data) ? 3_000 : false),
  });
  const [unloading, setUnloading] = useState<CancellationItem | null>(null);
  const [choosingPoint, setChoosingPoint] = useState<CancellationItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setUnloading(null);
    setChoosingPoint(null);
    setBusy(null);
  }, [requestId]);

  const cancellation = query.data;
  const expectsCancellation = ['CANCELLING', 'CANCELLED', 'PARTIALLY_COMPLETED'].includes(requestStatus) || hasCancelledDetails;
  if (!cancellation) {
    if (query.isError && expectsCancellation) {
      return (
        <View style={styles.cardSurface}>
          <View style={styles.cardHeader}>
            <Text variant="headline" style={styles.flex}>
              Cancellation
            </Text>
          </View>
          <View style={styles.cardBody}>
            <View style={styles.dangerCallout}>
              <Text variant="caption" color="dangerText" accessibilityRole="alert">
                {getUserErrorMessage(query.error, 'Cancellation status could not be loaded.')}
              </Text>
            </View>
            <Button
              title="Retry"
              variant="secondary"
              size="sm"
              onPress={() => {
                void query.refetch();
              }}
            />
          </View>
        </View>
      );
    }
    return null;
  }
  const active = cancellation.status !== 'FINALIZED';

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: key });
    onChanged();
  };
  const run = async (id: string, action: () => Promise<unknown>, success: string, fallback: string) => {
    if (busy) return;
    setBusy(id);
    try {
      await action();
      toast.success(success);
      refresh();
    } catch (failure) {
      toast.error(getUserErrorMessage(failure, fallback));
    } finally {
      setBusy(null);
    }
  };
  const robotName = (item: CancellationItem) => item.robotCode ?? item.jobNo;

  return (
    <View style={styles.cardSurface}>
      <View style={styles.cardHeader}>
        <Text variant="headline" style={styles.flex}>
          {cancellation.scope === 'DETAILS' ? 'Containers Cancelled' : 'Cancellation'}
        </Text>
        <StatusPill
          status={cancellation.status}
          label={cancellation.status === 'FINALIZED' ? t('Finished') : t(CANCELLATION_STATUS_TEXT[cancellation.status])}
          tone={cancellation.status === 'FINALIZED' ? 'neutral' : cancellationTone(cancellation.status)}
          size="sm"
        />
      </View>

      <View style={styles.cardBody}>
        <View style={styles.metricsBar}>
          <MetricCell label="Delivered" value={cancellation.delivered} styles={styles} />
          <View style={styles.metricDivider} />
          <MetricCell label="Unloaded" value={cancellation.handedOver} styles={styles} />
          <View style={styles.metricDivider} />
          <MetricCell label="Unpicked" value={cancellation.notPickedUp} styles={styles} />
          <View style={styles.metricDivider} />
          <MetricCell label="On robot" value={cancellation.onRobot} warn={cancellation.onRobot > 0} styles={styles} />
        </View>
        {cancellation.reason ? (
          <Text variant="caption" color="textSecondary">
            {t(cancellation.reason)}
          </Text>
        ) : null}
        {cancellation.lastError ? (
          <View style={styles.dangerCallout}>
            <Text variant="caption" color="dangerText" accessibilityRole="alert">
              {formatDispatchErrorMessage(localizeServerMessage(null, cancellation.lastError), t)}
            </Text>
          </View>
        ) : null}
      </View>

      {cancellation.items.map(item => {
        const step = robotNextStep(item);
        const stepParams = step.params
          ? {
              ...step.params,
              ...(step.params.code ? { code: humanizeEndpointCode(step.params.code, step.params.code) } : {}),
              ...(step.params.why ? { why: t(step.params.why) } : {}),
            }
          : undefined;
        const hideFinalizedIdleNext = !active && item.stage === 'DONE' && item.destinationStatus === 'NOT_NEEDED' && !item.destinationEndpointCode;
        const actions = openActions(item);
        const blocked = item.blockedActions ?? {};
        const onboard = cargoStillOnRobot(item).length;
        const PERMANENTLY_HIDDEN_REASONS = new Set(['reason_forbids_delivery', 'already_requested', 'already_at_recovery_point']);
        const shows = (action: CancellationAction) =>
          active &&
          onboard > 0 &&
          (actions.has(action) || (Boolean(blocked[action]) && !PERMANENTLY_HIDDEN_REASONS.has(blocked[action]!)));
        const reasons = Array.from(
          new Set(
            Object.values(blocked).filter(
              (why): why is string => !!why && !PERMANENTLY_HIDDEN_REASONS.has(why),
            ),
          ),
        );
        return (
          <React.Fragment key={item.jobId}>
            <View style={styles.headerDivider} />
            <View style={[styles.itemSection, step.warn && styles.itemSectionWarn]}>
              <View style={styles.heading}>
                <Text variant="bodyMedium" fontWeight="700" style={[styles.flex, styles.tabularNums]}>
                  {robotName(item)}
                </Text>
                <StatusPill
                  status={item.stage}
                  label={t(CANCELLATION_STAGE_TEXT[item.stage])}
                  size="sm"
                  tone={item.stage === 'DONE' ? 'success'
                    : item.stage === 'MANUAL' || item.stage === 'WAITING_ROBOT' || item.stage === 'SAFE_STOP' ? 'danger'
                      : item.stage === 'DELIVERING' || item.stage === 'TO_RECOVERY' ? 'info' : 'warning'}
                />
              </View>
              <View style={styles.where}>
                <MapPin size={14} color={step.warn ? colors.dangerText : colors.textSecondary} style={{ marginTop: 2 }} />
                <View style={styles.flex}>
                  <Text variant="bodyMedium">{t(step.where, stepParams)}</Text>
                  {step.next && !hideFinalizedIdleNext ? (
                    <Text variant="caption" color={step.warn ? 'dangerText' : 'textSecondary'}>
                      {t('Next: {step}', { step: t(step.next, stepParams) })}
                    </Text>
                  ) : null}
                </View>
              </View>
              {item.containers.length > 0 ? (
                <View style={styles.containerList}>
                  {item.containers.map((container, idx) => (
                    <React.Fragment key={container.containerId}>
                      {idx > 0 ? <View style={styles.containerDivider} /> : null}
                      <View style={styles.containerRow}>
                        <Text variant="code" fontWeight="600" style={[styles.flex, styles.tabularNums]}>
                          {container.barcode ?? container.containerId.slice(0, 8)}
                        </Text>
                        <StatusPill status={container.resolution ?? container.jobContainerStatus} size="sm" />
                      </View>
                    </React.Fragment>
                  ))}
                </View>
              ) : null}
              {active && onboard > 0 && canRecover && actions.has('UNLOAD_BY_SCAN') ? (
                <Button title={t('Unload Cargo ({count})', { count: onboard })} disabled={!!busy} onPress={() => setUnloading(item)} fullWidth icon={ScanLine} />
              ) : null}
              {canOperateJobs && shows('CONTINUE_DELIVERY') ? (
                <Button
                  title={item.phase === 'AT_DROPOFF' ? 'Confirm Drop-off' : 'Continue Delivery'}
                  variant="secondary" icon={Truck} fullWidth
                  disabled={!!busy || !actions.has('CONTINUE_DELIVERY')}
                  loading={busy === `${item.jobId}:deliver`}
                  onPress={() => { void run(`${item.jobId}:deliver`, () => deliverCancelledCargo(requestId, item.jobId),
                    t('{robot} is delivering remaining cargo.', { robot: robotName(item) }), 'Could not continue delivery.'); }}
                />
              ) : null}
              {canOperateJobs && shows('SEND_TO_RECOVERY') ? (
                <Button title="Move to Recovery Point" variant="secondary" icon={MapPin} fullWidth
                  disabled={!!busy || !actions.has('SEND_TO_RECOVERY')} onPress={() => setChoosingPoint(item)} />
              ) : null}
              {canOperateJobs && shows('REQUEST_MANUAL_HANDOVER') ? (
                <Button title="Request Manual Unload" variant="secondary" icon={Hand} fullWidth
                  disabled={!!busy || !actions.has('REQUEST_MANUAL_HANDOVER')}
                  loading={busy === `${item.jobId}:handover`}
                  onPress={() => { void run(`${item.jobId}:handover`, () => requestManualCargoHandover(requestId, item.jobId),
                    t('Manual unload requested for {robot}.', { robot: robotName(item) }), 'Could not request manual unload.'); }}
                />
              ) : null}
              {canOperateJobs && active && onboard > 0 ? reasons.map(why => (
                <Text key={why} variant="caption" color="textSecondary">
                  {t(BLOCKED_ACTION_TEXT[why] ?? formatDestinationNote(why))}
                </Text>
              )) : null}
              {item.handoverRequestedAt && active && onboard > 0 ? (
                <Text variant="caption" color="textSecondary">{t('Manual unload requested for this robot.')}</Text>
              ) : null}
            </View>
          </React.Fragment>
        );
      })}
      {unloading ? (
        <UnloadByScanSheet
          requestId={requestId}
          warehouseId={warehouseId}
          item={cancellation.items.find(item => item.jobId === unloading.jobId) ?? unloading}
          onDone={() => { setUnloading(null); refresh(); }}
          onScanned={refresh}
        />
      ) : null}
      {choosingPoint ? (
        <RecoveryPointSheet
          requestId={requestId}
          item={cancellation.items.find(item => item.jobId === choosingPoint.jobId) ?? choosingPoint}
          onClose={() => setChoosingPoint(null)}
          onSent={code => {
            setChoosingPoint(null);
            toast.success(t('{robot} takes its cargo to {code}.', { robot: robotName(choosingPoint), code: humanizeEndpointCode(code, code) }));
            refresh();
          }}
        />
      ) : null}
    </View>
  );
}

function MetricCell({ label, value, warn = false, styles }: {
  label: string;
  value: number;
  warn?: boolean;
  styles: ReturnType<typeof createStyles>;
}) {
  return (
    <View style={[styles.metricCell, warn && styles.metricCellWarn]}>
      <Text variant="headline" fontWeight="700" color={warn ? 'warningText' : 'textPrimary'} style={styles.tabularNums}>
        {String(value)}
      </Text>
      <Text variant="caption" color={warn ? 'warningText' : 'textSecondary'} numberOfLines={1}>
        {t(label)}
      </Text>
    </View>
  );
}

/** Pick the wait / queue point the robot takes its cargo to (the nearest free one is chosen first). */
function RecoveryPointSheet({ requestId, item, onClose, onSent }: {
  requestId: string; item: CancellationItem; onClose: () => void; onSent: (code: string) => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const points = useQuery({
    queryKey: ['transport-request-cancellation', requestId, item.jobId, 'recovery-points'],
    queryFn: () => getRecoveryPoints(requestId, item.jobId),
  });
  const [chosen, setChosen] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const list = points.data ?? [];
  const selected = chosen ?? list.find(point => point.free)?.endpointId ?? null;

  const send = async () => {
    if (!selected || sending) return;
    setSending(true);
    setSubmitError(null);
    try {
      await sendCancelledCargoToRecovery(requestId, item.jobId, selected);
      onSent(list.find(point => point.endpointId === selected)?.code ?? '');
    } catch (failure) {
      setSubmitError(getUserErrorMessage(failure, 'The robot could not be sent to the recovery point.'));
    } finally {
      setSending(false);
    }
  };

  return (
    <BottomSheet autoHeight dismissible={!sending} onClose={onClose} accessibilityLabel={t('Send To Recovery Point')}>
      <View style={styles.sheetWrap}>
        <View style={styles.sheetHeader}>
          <View style={styles.headerMeta}>
            <Text variant="title" numberOfLines={1}>
              Recovery Point
            </Text>
            <Text variant="code" color="textSecondary" numberOfLines={1} style={styles.tabularNums}>
              {item.robotCode ?? item.jobNo}
            </Text>
          </View>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onClose();
            }}
            disabled={sending}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Cancel')}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.closeBtnPressed, sending && styles.disabled]}
          >
            <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
          </Pressable>
        </View>

        <View style={styles.headerDivider} />

        <ScrollView
          style={styles.sheetScroll}
          contentContainerStyle={styles.sheetBody}
          showsVerticalScrollIndicator={false}
        >
          <Text variant="caption" color="textSecondary">
            {t('Robot navigates to the selected point and holds for scan-based unloading.')}
          </Text>
          {points.isPending ? (
            <View style={styles.loadingWrap}>
              <ActivityIndicator color={colors.textSecondary} />
            </View>
          ) : null}
          {points.isError ? (
            <View style={styles.dangerCallout}>
              <Text variant="body" color="dangerText" accessibilityRole="alert">
                {getUserErrorMessage(points.error, 'Recovery points could not be loaded.')}
              </Text>
              <Button
                title="Retry"
                variant="secondary"
                size="sm"
                onPress={() => {
                  void points.refetch();
                }}
              />
            </View>
          ) : null}
          {!points.isPending && !points.isError && list.length === 0 ? (
            <View style={styles.dangerCallout}>
              <Text variant="body" color="dangerText" accessibilityRole="alert">
                {t('This map has no wait / queue point.')}
              </Text>
            </View>
          ) : null}
          {list.length > 0 ? (
            <View style={styles.groupedSurface}>
              {list.map((point, index) => {
                const isSelected = point.endpointId === selected;
                return (
                  <React.Fragment key={point.endpointId}>
                    {index > 0 ? <View style={styles.pointDivider} /> : null}
                    <Pressable
                      disabled={!point.free || sending}
                      onPress={() => {
                        triggerHaptic('tap');
                        setChosen(point.endpointId);
                        if (submitError) setSubmitError(null);
                      }}
                      style={({ pressed }) => [
                        styles.pointRow,
                        isSelected && styles.pointRowSelected,
                        pressed && point.free && !sending && styles.rowPressed,
                        (!point.free || sending) && styles.pointTaken,
                      ]}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: isSelected, disabled: !point.free || sending }}
                    >
                      <MapPin
                        size={17}
                        strokeWidth={1.9}
                        color={isSelected ? colors.textPrimary : colors.textSecondary}
                      />
                      <View style={styles.flex}>
                        {(() => {
                          const displayPointName =
                            point.name && !/^EP-/i.test(point.name.trim())
                              ? point.name.trim()
                              : humanizeEndpointCode(point.code, point.code);
                          const displayPointCode = humanizeEndpointCode(point.code, point.code);
                          return (
                            <>
                              <Text variant="bodyMedium" fontWeight="600" numberOfLines={1}>
                                {displayPointName}
                              </Text>
                              {displayPointName !== displayPointCode ? (
                                <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                  {displayPointCode}
                                </Text>
                              ) : null}
                            </>
                          );
                        })()}
                      </View>
                      <Text variant="caption" color="textSecondary" style={styles.tabularNums}>
                        {point.free ? (point.distanceMeters != null ? `${point.distanceMeters.toFixed(1)} m` : '') : t('In use')}
                      </Text>
                      {isSelected ? <Check size={17} strokeWidth={2.3} color={colors.textPrimary} /> : null}
                    </Pressable>
                  </React.Fragment>
                );
              })}
            </View>
          ) : null}
          {submitError ? (
            <View style={styles.dangerCallout}>
              <Text variant="body" color="dangerText" accessibilityRole="alert">
                {submitError}
              </Text>
            </View>
          ) : null}
        </ScrollView>

        <View style={styles.stickyFooter}>
          <Button
            title="Send Robot"
            size="lg"
            onPress={() => {
              void send();
            }}
            loading={sending}
            disabled={!selected}
            fullWidth
            icon={MapPin}
          />
        </View>
      </View>
    </BottomSheet>
  );
}

interface UnloadByScanSheetProps {
  requestId: string;
  warehouseId: string;
  item: CancellationItem;
  onScanned: () => void;
  onDone: () => void;
}

/** Choose where the containers go, then scan each one as it comes off the robot. */
function UnloadByScanSheet({ requestId, warehouseId, item, onScanned, onDone }: UnloadByScanSheetProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [shelfId, setShelfId] = useState<string | null>(null);
  const [level, setLevel] = useState('1');
  const [scanning, setScanning] = useState(false);
  const modalSlot = useModalSlot<'sheet' | 'scanner'>(scanning ? 'scanner' : 'sheet');
  const shelves = useQuery({
    queryKey: ['storage-locations', warehouseId, 'active'],
    queryFn: () => listStorageLocations({ warehouseId, activeOnly: true }),
  });
  const levelNo = Number.parseInt(level, 10) || 0;
  const setLevelNumber = (next: number) => setLevel(String(Math.max(1, Math.min(99, next))));
  const shelf = shelves.data?.items.find(location => location.id === shelfId);
  const remaining = cargoStillOnRobot(item).length;

  useEffect(() => {
    if (remaining === 0 && scanning) {
      setScanning(false);
    }
  }, [remaining, scanning]);

  const onScan = async (barcode: string): Promise<ScanFeedback> => {
    const match = matchScannedContainer(item, barcode);
    if (match.kind === 'already') return { ok: true, message: t('{code} was already unloaded.', { code: match.barcode }) };
    if (match.kind === 'not_on_robot') return { ok: false, message: t('{code} is not on this robot.', { code: match.barcode }) };
    try {
      await handOverCancelledCargo(requestId, item.jobId, {
        containerId: match.containerId, scannedBarcode: match.barcode, storageLocationId: shelfId!, levelNo,
      });
      onScanned();
      const doneMessage = t('{code} unloaded to {shelf} level {level}.', {
        code: match.barcode,
        shelf: shelf?.code ?? '',
        level: levelNo,
      });
      if (remaining <= 1) {
        triggerHaptic('success');
        toast.success(doneMessage);
        setScanning(false);
        onDone();
      }
      return { ok: true, message: doneMessage };
    } catch (failure) {
      return { ok: false, message: getUserErrorMessage(failure, 'This container could not be unloaded.') };
    }
  };

  return (
    <>
      <BottomSheet
        visible={modalSlot.active === 'sheet'}
        autoHeight
        onClose={onDone}
        onDismiss={modalSlot.notifyDismissed}
        accessibilityLabel={t('Unload By Scan')}
      >
        <View style={styles.sheetWrap}>
          <View style={styles.sheetHeader}>
            <View style={styles.headerMeta}>
              <Text variant="title" numberOfLines={1}>
                Unload Cargo
              </Text>
              <Text variant="code" color="textSecondary" numberOfLines={1} style={styles.tabularNums}>
                {item.robotCode ?? item.jobNo}
              </Text>
            </View>
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                onDone();
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('Done')}
              style={({ pressed }) => [styles.closeBtn, pressed && styles.closeBtnPressed]}
            >
              <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
            </Pressable>
          </View>

          <View style={styles.headerDivider} />

          <ScrollView
            style={styles.sheetScroll}
            contentContainerStyle={styles.sheetBody}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Text variant="caption" color="textSecondary">
              {t('Select destination shelf and level, then scan each container as you unload it.')}
            </Text>

            <View style={styles.sectionBlock}>
              <Text variant="label" color="textSecondary">
                {t('Shelf')}
              </Text>
              {shelves.isPending ? (
                <View style={styles.loadingWrap}>
                  <ActivityIndicator color={colors.textSecondary} />
                </View>
              ) : null}
              {shelves.isError ? (
                <View style={styles.dangerCallout}>
                  <Text variant="body" color="dangerText" accessibilityRole="alert">
                    {getUserErrorMessage(shelves.error, 'Shelves could not be loaded.')}
                  </Text>
                  <Button
                    title="Retry"
                    variant="secondary"
                    size="sm"
                    onPress={() => {
                      void shelves.refetch();
                    }}
                  />
                </View>
              ) : null}
              {!shelves.isPending && !shelves.isError && !shelves.data?.items.length ? (
                <View style={styles.dangerCallout}>
                  <Text variant="body" color="dangerText" accessibilityRole="alert">
                    {t('No active shelves are configured in this warehouse.')}
                  </Text>
                </View>
              ) : null}
              <View style={styles.shelves}>
                {shelves.data?.items.map((location) => {
                  const selected = location.id === shelfId;
                  return (
                    <Pressable
                      key={location.id}
                      onPress={() => {
                        triggerHaptic('tap');
                        setShelfId(location.id);
                      }}
                      style={({ pressed }) => [
                        styles.shelfChip,
                        selected && styles.shelfChipSelected,
                        pressed && styles.pressed,
                      ]}
                      accessibilityRole="radio"
                      accessibilityState={{ selected }}
                    >
                      {selected ? <Check size={14} strokeWidth={2.4} color={colors.darkActionText} /> : null}
                      <Text
                        variant="caption"
                        fontWeight={selected ? '600' : '500'}
                        color={selected ? colors.darkActionText : colors.textPrimary}
                      >
                        {location.name || location.code}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.groupedSurface}>
              <View style={styles.inlineRow}>
                <Text variant="bodyMedium" fontWeight="600" style={styles.flex}>
                  Level
                </Text>
                <View style={styles.compactStepper}>
                  <Pressable
                    style={({ pressed }) => [
                      styles.stepperBtn,
                      levelNo <= 1 && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    hitSlop={6}
                    disabled={levelNo <= 1}
                    onPress={() => {
                      triggerHaptic('tap');
                      setLevelNumber(levelNo - 1);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={t('Fewer')}
                  >
                    <SharpMinus size={15} color={levelNo <= 1 ? colors.textMuted : colors.textPrimary} />
                  </Pressable>
                  <TextInput
                    style={[styles.stepperValue, styles.tabularNums]}
                    value={level}
                    onChangeText={(text) => setLevel(text.replace(/[^0-9]/g, '').slice(0, 2))}
                    keyboardType="number-pad"
                    selectTextOnFocus
                    accessibilityLabel={t('Level')}
                  />
                  <Pressable
                    style={({ pressed }) => [
                      styles.stepperBtn,
                      levelNo >= 99 && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    hitSlop={6}
                    disabled={levelNo >= 99}
                    onPress={() => {
                      triggerHaptic('tap');
                      setLevelNumber(levelNo + 1);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={t('More')}
                  >
                    <SharpPlus size={15} color={levelNo >= 99 ? colors.textMuted : colors.textPrimary} />
                  </Pressable>
                </View>
              </View>
            </View>
          </ScrollView>

          <View style={styles.stickyFooter}>
            <Button
              title={t('Scan Containers ({count})', { count: remaining })}
              icon={ScanLine}
              size="lg"
              onPress={() => setScanning(true)}
              disabled={!shelfId || !(levelNo >= 1) || remaining === 0}
              fullWidth
            />
          </View>
        </View>
      </BottomSheet>
      <Scanner
        visible={modalSlot.active === 'scanner'}
        continuous
        expect={['CONTAINER']}
        title="Scan Each Container"
        onClose={() => setScanning(false)}
        onDismiss={modalSlot.notifyDismissed}
        onScanResult={barcode => onScan(barcode)}
      />
    </>
  );
}

const createStyles = (colors: ThemeColors, _shadows: unknown, isDark: boolean) =>
  StyleSheet.create({
    flex: { flex: 1, minWidth: 0 },
    tabularNums: { fontVariant: ['tabular-nums'] },
    cardSurface: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    cardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 16,
      paddingTop: 14,
      paddingBottom: 10,
    },
    cardBody: {
      paddingHorizontal: 16,
      paddingBottom: 14,
      gap: 10,
    },
    metricsBar: {
      flexDirection: 'row',
      alignItems: 'stretch',
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    metricCell: {
      flex: 1,
      minWidth: 0,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 10,
      paddingHorizontal: 4,
      gap: 2,
    },
    metricCellWarn: { backgroundColor: colors.warningBg },
    metricDivider: { width: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    heading: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    itemSection: { padding: 16, gap: 10 },
    itemSectionWarn: {
      backgroundColor: colors.dangerBg,
      borderTopWidth: 1,
      borderTopColor: colors.dangerBorder,
    },
    where: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
    containerList: {
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    containerDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.rowSeparator, marginLeft: 12 },
    containerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
    sheetWrap: { flexShrink: 1 },
    sheetHeader: {
      paddingHorizontal: 20,
      paddingTop: 2,
      paddingBottom: 12,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    headerMeta: { flex: 1, minWidth: 0, gap: 2 },
    headerDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    closeBtn: {
      width: 32,
      height: 32,
      borderRadius: radii.full,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    closeBtnPressed: { opacity: 0.72, transform: [{ scale: 0.94 }] },
    sheetScroll: { flexGrow: 0, flexShrink: 1 },
    sheetBody: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 18, gap: 14 },
    loadingWrap: { paddingVertical: 16, alignItems: 'center' },
    dangerCallout: {
      padding: 12,
      gap: 8,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.dangerBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder,
    },
    groupedSurface: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    pointDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 44,
    },
    pointRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 54,
      paddingHorizontal: 14,
      paddingVertical: 10,
      backgroundColor: colors.surface,
    },
    pointRowSelected: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : colors.surfaceSubtle,
    },
    rowPressed: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.1)' : colors.surfaceMuted,
    },
    pointTaken: { opacity: 0.45 },
    sectionBlock: { gap: 8 },
    shelves: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    shelfChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 9,
      borderRadius: radii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
    },
    shelfChipSelected: {
      backgroundColor: colors.darkAction,
      borderColor: colors.darkAction,
    },
    inlineRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      minHeight: 54,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    compactStepper: {
      flexDirection: 'row',
      alignItems: 'center',
      height: 44,
      padding: 3,
      borderRadius: radii.control,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
    },
    stepperBtn: {
      width: 38,
      height: 38,
      borderRadius: 7,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surface,
    },
    stepperValue: {
      width: 44,
      height: 38,
      padding: 0,
      textAlign: 'center',
      fontSize: 15,
      ...typography.sansBold,
      color: colors.textPrimary,
    },
    stickyFooter: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 2,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: colors.surface,
    },
    pressed: { opacity: 0.76 },
    disabled: { opacity: 0.45 },
  });
