import { AlertTriangle, Bot, Check, Clock, Lock, Package, Route, ScanLine } from 'lucide-react-native';
import React, { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import {
  beginHandoverStop, claimHandoverStop, confirmHandoverStop, extendHandoverStop,
  getHandoverStopAction, getUserErrorMessage, isHandoverStopActionAllowed, recordHandoverStopScans, releaseHandoverStop,
} from '../../shared/api';
import { t } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import {
  EASE_OUT,
  SPRING_POP,
  useReducedMotionPreference,
} from '../../shared/motion';
import { Scanner, type ScanFeedback } from '../../shared/scan/Scanner';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import type { HandoverStopResponse, JobDetailResponse } from '../../shared/types/contracts';
import { BarcodeScanField, Button, Card, CurvedChevronRight, ProgressMeter, StatusPill, Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  handoverStopOwnerState, recordStopScan, stopScanProgress,
} from './handoverData';
import { formatDeadlineCountdown, formatJobClockTime, type JobContainerItem } from './jobData';
import { displayCode } from '../../shared/displayCode';

function formatRelativeRoute(routeLabel: string | undefined, placeName: string): string | null {
  if (!routeLabel) return null;
  const parts = routeLabel.split(/\s*(?:→|➔|->)\s*/);
  if (parts.length === 2) {
    const [from, to] = [parts[0].trim(), parts[1].trim()];
    const current = placeName.trim();
    if (from === current && to && to !== current) {
      return t('To {place}', { place: to });
    }
    if (to === current && from && from !== current) {
      return t('From {place}', { place: from });
    }
  }
  return routeLabel;
}

export interface HandoverStopJobMeta {
  workflowName?: string;
  routeLabel?: string;
  robotCode?: string;
  productSummary?: string;
  otherContainers?: JobContainerItem[];
}

interface HandoverStopCardProps {
  stop: HandoverStopResponse;
  placeName: string;
  jobMeta?: HandoverStopJobMeta;
  accountId?: string | null;
  canOperate: boolean;
  showJobLink?: boolean;
  onOpenJob?: () => void;
  onUpdated: (updated: HandoverStopResponse) => void;
  onConfirmedJob?: (job: JobDetailResponse) => void;
  onReportContainerProblem?: (category: 'WRONG_CONTAINER' | 'MISSING_CONTAINER', containerId?: string) => void;
  onRefresh: () => Promise<unknown>;
}

function PulsingIndicatorDot({
  color,
  pulse,
  reducedMotion,
  style,
}: {
  color: string;
  pulse: boolean;
  reducedMotion: boolean;
  style: object;
}) {
  const opacity = useSharedValue(1);

  useEffect(() => {
    cancelAnimation(opacity);
    if (!pulse || reducedMotion) {
      opacity.value = 1;
      return;
    }
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.38, { duration: 800, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 800, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(opacity);
  }, [pulse, reducedMotion, opacity]);

  const animStyle = useAnimatedStyle(
    () => ({ opacity: opacity.value }),
    Platform.OS === 'web' ? [opacity] : undefined,
  );

  return <Animated.View style={[style, { backgroundColor: color }, animStyle]} />;
}

function UrgentClockIcon({
  urgent,
  color,
  reducedMotion,
}: {
  urgent: boolean;
  color: string;
  reducedMotion: boolean;
}) {
  const opacity = useSharedValue(1);

  useEffect(() => {
    cancelAnimation(opacity);
    if (!urgent || reducedMotion) {
      opacity.value = 1;
      return;
    }
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.4, { duration: 550, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 550, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(opacity);
  }, [urgent, reducedMotion, opacity]);

  const animStyle = useAnimatedStyle(
    () => ({ opacity: opacity.value }),
    Platform.OS === 'web' ? [opacity] : undefined,
  );

  return (
    <Animated.View style={[{ flexShrink: 0 }, animStyle]}>
      <Clock size={13} color={color} />
    </Animated.View>
  );
}

function ManifestContainerRow({
  label,
  productSummary,
  isScanned,
  reducedMotion,
  styles,
}: {
  label: string;
  productSummary?: string;
  isScanned: boolean;
  reducedMotion: boolean;
  styles: ReturnType<typeof createStyles>;
}) {
  const prevScannedRef = useRef(isScanned);
  const flashOpacity = useSharedValue(0);
  const rowScale = useSharedValue(1);

  useEffect(() => {
    const wasScanned = prevScannedRef.current;
    prevScannedRef.current = isScanned;
    if (!wasScanned && isScanned) {
      cancelAnimation(flashOpacity);
      cancelAnimation(rowScale);
      flashOpacity.value = 1;
      flashOpacity.value = withTiming(0, { duration: 560, easing: EASE_OUT });
      if (!reducedMotion) {
        rowScale.value = withSequence(
          withTiming(1.015, { duration: 95, easing: EASE_OUT }),
          withSpring(1, SPRING_POP),
        );
      }
    }
  }, [isScanned, reducedMotion, flashOpacity, rowScale]);

  const washStyle = useAnimatedStyle(
    () => ({ opacity: flashOpacity.value }),
    Platform.OS === 'web' ? [flashOpacity] : undefined,
  );

  const rowAnimStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: rowScale.value }] }),
    Platform.OS === 'web' ? [rowScale] : undefined,
  );

  return (
    <Animated.View style={[styles.manifestRow, rowAnimStyle]}>
      <Animated.View pointerEvents="none" style={[styles.manifestFlashWash, washStyle]} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text variant="body" color="textPrimary" style={styles.monoText}>
          {label}
        </Text>
        {productSummary ? (
          <Text variant="caption" color="textSecondary" numberOfLines={1}>
            {productSummary}
          </Text>
        ) : null}
      </View>
      <StatusPill
        status={isScanned ? 'CONFIRMED' : 'WAITING'}
        label={isScanned ? t('Scanned') : t('To Scan')}
        tone={isScanned ? 'success' : 'neutral'}
        size="sm"
      />
    </Animated.View>
  );
}

function ConfirmReadyEmphasis({
  reducedMotion,
  children,
}: {
  reducedMotion: boolean;
  children: React.ReactNode;
}) {
  const scale = useSharedValue(reducedMotion ? 1 : 0.96);
  const opacity = useSharedValue(0.6);

  useEffect(() => {
    opacity.value = withTiming(1, { duration: 160, easing: EASE_OUT });
    if (!reducedMotion) {
      scale.value = withSpring(1, SPRING_POP);
    }
  }, [reducedMotion, scale, opacity]);

  const animStyle = useAnimatedStyle(
    () => ({
      opacity: opacity.value,
      transform: [{ scale: scale.value }],
    }),
    Platform.OS === 'web' ? [opacity, scale] : undefined,
  );

  return <Animated.View style={animStyle}>{children}</Animated.View>;
}

export function HandoverStopCard({
  stop,
  placeName,
  jobMeta,
  accountId,
  canOperate,
  showJobLink = false,
  onOpenJob,
  onUpdated,
  onConfirmedJob,
  onReportContainerProblem,
  onRefresh,
}: HandoverStopCardProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const { language } = useLanguage();
  const reducedMotion = useReducedMotionPreference();
  const [busy, setBusy] = useState<'claim' | 'begin' | 'release' | 'extend' | 'confirm' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scannedByContainerId, setScannedByContainerId] = useState<Record<string, string>>({});
  const scansRef = useRef<Record<string, string>>({});
  const [manualCode, setManualCode] = useState('');
  const [scanError, setScanError] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [showOtherContainers, setShowOtherContainers] = useState(false);

  const hasDeadline = Boolean(stop.beginDeadline || stop.workDeadline);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!hasDeadline) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [hasDeadline, stop.beginDeadline, stop.workDeadline]);

  useEffect(() => {
    setError(null);
  }, [stop.id, stop.moveId, stop.version]);

  useEffect(() => {
    scansRef.current = {};
    setScannedByContainerId({});
    setManualCode('');
    setScanError(null);
    setScannerOpen(false);
    setShowOtherContainers(false);
  }, [stop.id, stop.moveId]);

  const owner = handoverStopOwnerState(stop, accountId);
  const claimAction = getHandoverStopAction(stop, 'CLAIM');
  const canClaim = canOperate && isHandoverStopActionAllowed(stop, 'CLAIM');
  const canBegin = canOperate && isHandoverStopActionAllowed(stop, 'BEGIN');
  const canRelease = canOperate && isHandoverStopActionAllowed(stop, 'RELEASE');
  const canExtend = canOperate && isHandoverStopActionAllowed(stop, 'EXTEND');
  const confirmAction = getHandoverStopAction(stop, 'CONFIRM');
  const canConfirm = canOperate && isHandoverStopActionAllowed(stop, 'CONFIRM');
  const beginAction = getHandoverStopAction(stop, 'BEGIN');
  const waitingForArrival = owner === 'mine' && !stop.beganAt && beginAction?.reason === 'handover_robot_not_ready';
  const blockedByZonePriority = owner === 'free' && !canClaim && claimAction?.reason === 'handover_work_zone_priority';
  const progress = stopScanProgress(stop, scannedByContainerId);
  const isScanningPhase = owner === 'mine' && Boolean(stop.beganAt) && canOperate;
  const robotButtonReady = Boolean(stop.robotButtonEnabled && stop.scannedAt);

  // All containers scanned: send the scans so the robot button is armed (one press on the robot confirms them all).
  const sentScansFor = useRef<string | null>(null);
  useEffect(() => {
    if (!isScanningPhase || !progress.complete || !stop.robotButtonEnabled || stop.scannedAt || busy) return;
    const key = `${stop.id}:${stop.moveId}:${stop.version}`;
    if (sentScansFor.current === key) return;
    sentScansFor.current = key;
    void (async () => {
      try {
        onUpdated(await recordHandoverStopScans(stop.jobId, stop.id, stop.moveId, stop.version, progress.payload));
        triggerHaptic('success');
      } catch (failure) {
        setError(getUserErrorMessage(failure, 'The robot button could not be armed. Confirm on the phone instead.'));
        void onRefresh();
      }
    })();
  }, [isScanningPhase, progress.complete, progress.payload, stop, busy, onUpdated, onRefresh]);

  const runAction = async (
    kind: 'claim' | 'begin' | 'release' | 'extend',
    action: () => Promise<HandoverStopResponse>,
  ) => {
    if (busy) return;
    triggerHaptic('tap');
    setBusy(kind);
    setError(null);
    try {
      const updated = await action();
      if (kind === 'claim' || kind === 'begin') triggerHaptic('success');
      onUpdated(updated);
    } catch (failure) {
      setError(getUserErrorMessage(failure, 'The handover action failed. Refresh and try again.'));
      void onRefresh();
    } finally {
      setBusy(null);
    }
  };

  const applyScan = (rawCode: string): ScanFeedback => {
    const trimmed = rawCode.trim();
    const { matchedContainerId, duplicate, nextScans } = recordStopScan(stop, scansRef.current, trimmed);
    if (!matchedContainerId) {
      const msg = t('Code "{code}" is not in this handover stop.', { code: trimmed || '—' });
      setScanError(msg);
      return { ok: false, message: msg };
    }
    scansRef.current = nextScans;
    setScannedByContainerId(nextScans);
    setManualCode('');
    setScanError(null);
    const nextProgress = stopScanProgress(stop, nextScans);
    if (nextProgress.complete) {
      setScannerOpen(false);
    }
    const label = nextScans[matchedContainerId];
    triggerHaptic('success');
    return {
      ok: true,
      message: duplicate
        ? t('Already scanned: {code}', { code: label })
        : t('Verified: {code}', { code: label }),
    };
  };

  const handleConfirmAll = async () => {
    if (busy || !canConfirm || !progress.complete) return;
    triggerHaptic('tap');
    setBusy('confirm');
    setError(null);
    try {
      const updatedJob = await confirmHandoverStop(
        stop.jobId,
        stop.id,
        stop.moveId,
        stop.version,
        progress.payload,
      );
      triggerHaptic('success');
      scansRef.current = {};
      setScannedByContainerId({});
      onConfirmedJob?.(updatedJob);
      void onRefresh();
    } catch (failure) {
      setError(getUserErrorMessage(failure, 'The handover confirmation failed. Refresh and try again.'));
      void onRefresh();
    } finally {
      setBusy(null);
    }
  };

  const actionLabel =
    stop.action === 'PICKUP'
      ? 'Pickup'
      : stop.action === 'DROPOFF'
        ? 'Drop-off'
        : stop.action;

  const claimTitle =
    stop.action === 'PICKUP'
      ? 'Claim Pickup'
      : stop.action === 'DROPOFF'
        ? 'Claim Drop-off'
        : 'Claim Handover';

  const ownerLabel =
    owner === 'mine'
      ? 'Claimed by You'
      : owner === 'other'
        ? t('Claimed by {name}', { name: stop.claimedByName || t('Another Operator') })
        : null;

  const firstContainerCode =
    displayCode(stop.containers[0]?.barcode);
  const extraContainerCount = Math.max(0, stop.containers.length - 1);

  const workCountdown = formatDeadlineCountdown(stop.workDeadline, nowMs, language);
  const workClock = formatJobClockTime(stop.workDeadline);
  const beginCountdown = formatDeadlineCountdown(stop.beginDeadline, nowMs, language);
  const beginClock = formatJobClockTime(stop.beginDeadline);
  const startedClock = formatJobClockTime(stop.beganAt);
  const otherContainers = jobMeta?.otherContainers ?? [];
  const relativeRoute = formatRelativeRoute(jobMeta?.routeLabel, placeName);
  const isAtStop = Boolean(stop.robotReadyAt);
  const priorityAccentColor =
    owner === 'mine' ? colors.primary : isAtStop ? colors.warning : colors.info;
  const showStatusGroup =
    Boolean(ownerLabel) ||
    Boolean(stop.beganAt) ||
    Boolean(stop.beginDeadline) ||
    blockedByZonePriority ||
    waitingForArrival;

  const headerAndTitleBlock = (
    <View style={styles.titleBlock}>
      <View style={styles.headerRow}>
        <Text variant="caption" fontWeight="600" color="textSecondary" style={styles.tabularNums}>
          {showJobLink ? `${t(actionLabel)} · ${stop.jobNo}` : t(actionLabel)}
        </Text>
        <View style={styles.headerStatusGroup}>
          <View style={styles.statusIndicator}>
            <PulsingIndicatorDot
              color={isAtStop ? colors.warning : colors.info}
              pulse={isAtStop}
              reducedMotion={reducedMotion}
              style={styles.statusIndicatorDot}
            />
            <Text
              variant="caption"
              fontWeight="600"
              color={isAtStop ? 'warningText' : 'infoText'}
            >
              {isAtStop ? t('At Stop') : t('En Route')}
            </Text>
          </View>
          {showJobLink && onOpenJob ? (
            <CurvedChevronRight size={16} color={colors.textPrimary} style={{ flexShrink: 0 }} />
          ) : null}
        </View>
      </View>

      <Text variant="headline" display="semibold" color="textPrimary" numberOfLines={2} style={styles.placeTitle}>
        {placeName}
      </Text>

      {jobMeta?.robotCode || relativeRoute ? (
        <View style={styles.jobMetaInline}>
          {jobMeta?.robotCode ? (
            <View style={styles.jobMetaPiece}>
              <Bot size={13} color={colors.textMuted} style={{ flexShrink: 0 }} />
              <Text variant="code" color="textSecondary">{jobMeta.robotCode}</Text>
            </View>
          ) : null}
          {relativeRoute ? (
            <View style={styles.jobMetaPiece}>
              <Route size={13} color={colors.textMuted} style={{ flexShrink: 0 }} />
              <Text variant="caption" color="textSecondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                {relativeRoute}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  return (
    <Card
      padding="md"
      gap={10}
      contentStyle={styles.cardContentWithAccent}
    >
      <View
        pointerEvents="none"
        style={[styles.priorityAccentBar, { backgroundColor: priorityAccentColor }]}
      />
      {showJobLink && onOpenJob ? (
        <Pressable
          onPress={() => {
            triggerHaptic('tap');
            onOpenJob();
          }}
          accessibilityRole="button"
          accessibilityLabel={`${t('Open Job')} · ${stop.jobNo}`}
          style={({ pressed }) => [pressed && { opacity: 0.72 }]}
        >
          {headerAndTitleBlock}
        </Pressable>
      ) : headerAndTitleBlock}

      {!isScanningPhase ? (
        <View style={styles.containerStrip}>
          <Package size={14} color={colors.textSecondary} style={{ flexShrink: 0 }} />
          <View style={styles.containerStripBody}>
            <View style={styles.containerStripHeader}>
              <View style={styles.containerPrimaryCluster}>
                <Text
                  variant="code"
                  color="textPrimary"
                  numberOfLines={1}
                  style={[styles.monoText, { flexShrink: 1 }]}
                >
                  {firstContainerCode}
                </Text>
                {extraContainerCount > 0 ? (
                  <View style={styles.extraCountChip}>
                    <Text mono color="textSecondary" style={styles.extraCountText}>
                      +{extraContainerCount}
                    </Text>
                  </View>
                ) : null}
              </View>
              {stop.containers.length > 1 ? (
                <Text variant="caption" color="textSecondary" style={styles.tabularNums}>
                  {t('{count} containers', { count: stop.containers.length })}
                </Text>
              ) : null}
            </View>
            {jobMeta?.productSummary ? (
              <Text variant="caption" color="textSecondary" numberOfLines={1}>
                {jobMeta.productSummary}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {showStatusGroup ? (
      <View style={styles.statusGroup}>
        {owner === 'mine' ? (
          <Text variant="caption" color="textPrimary" fontWeight="600" style={styles.tabularNums}>
            {stop.beganAt && startedClock ? `${t('Claimed by You')} · ${startedClock}` : t('Claimed by You')}
          </Text>
        ) : ownerLabel ? (
          <Text variant="caption" color="warningText" fontWeight="500">
            {ownerLabel}
          </Text>
        ) : null}

        {stop.beganAt ? (
          stop.workDeadline ? (
            <View style={styles.deadlineRow}>
              <View style={[styles.deadlineMeta, styles.deadlineText]}>
                <UrgentClockIcon
                  urgent={Boolean(workCountdown?.urgent)}
                  color={workCountdown?.urgent ? colors.dangerText : colors.warningText}
                  reducedMotion={reducedMotion}
                />
                <Text
                  variant="caption"
                  color={workCountdown?.urgent ? 'dangerText' : 'warningText'}
                  fontWeight={workCountdown?.urgent ? '600' : '500'}
                  style={[styles.deadlineText, styles.tabularNums]}
                >
                  {workCountdown
                    ? `${workCountdown.text}${workClock ? ` · ${workClock}` : ''}`
                    : (workClock ?? '—')}
                </Text>
              </View>
              {canExtend ? (
                <Pressable
                  onPress={() => {
                    void runAction('extend', () =>
                      extendHandoverStop(stop.jobId, stop.id, stop.moveId, stop.version),
                    );
                  }}
                  disabled={!!busy}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  accessibilityRole="button"
                  accessibilityLabel={t('Extend Time')}
                  style={({ pressed }) => [
                    styles.extendChip,
                    pressed && styles.extendChipPressed,
                    !!busy && styles.extendChipDisabled,
                  ]}
                >
                  <Text variant="caption" color="primaryText" fontWeight="600">
                    {busy === 'extend' ? t('Extending…') : t('Extend')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null
        ) : stop.beginDeadline ? (
          <View style={styles.deadlineMeta}>
            <UrgentClockIcon
              urgent={Boolean(beginCountdown?.urgent)}
              color={beginCountdown?.urgent ? colors.dangerText : colors.warningText}
              reducedMotion={reducedMotion}
            />
            <Text
              variant="caption"
              color={beginCountdown?.urgent ? 'dangerText' : 'warningText'}
              fontWeight={beginCountdown?.urgent ? '600' : '500'}
              style={[styles.deadlineText, styles.tabularNums]}
            >
              {beginCountdown
                ? `${beginCountdown.text}${beginClock ? ` · ${beginClock}` : ''}`
                : (beginClock ?? '—')}
            </Text>
          </View>
        ) : owner === 'mine' && !stop.robotReadyAt && !waitingForArrival ? (
          <Text variant="caption" color="textSecondary">
            Pre-arrival claim: begin window starts once robot arrives.
          </Text>
        ) : null}

        {blockedByZonePriority ? (
          <Text variant="caption" color="warningText">
            {stop.warehouseOpensAt
              ? t('Reserved for work zone until {time}', { time: formatJobClockTime(stop.warehouseOpensAt) ?? '—' })
              : t('Reserved for Staff in this work zone')}
          </Text>
        ) : null}

        {waitingForArrival ? (
          <Text variant="caption" color="textSecondary">
            Wait until the robot reaches this stop to begin handover.
          </Text>
        ) : null}
      </View>
      ) : null}

      {isScanningPhase ? (
        <View style={styles.confirmSection}>
          <View style={styles.scanHeaderBlock}>
            <View style={styles.scanHeaderRow}>
              <Text variant="label" color="textMuted" style={styles.scanHeaderEyebrow}>
                Scan Manifest
              </Text>
              <View style={styles.scanHeaderRight}>
                {progress.complete ? (
                  <Text variant="caption" fontWeight="600" color="successText">
                    {t('Ready to confirm')}
                  </Text>
                ) : null}
                <View
                  style={[
                    styles.scanCountPill,
                    progress.complete ? styles.scanCountPillDone : styles.scanCountPillActive,
                  ]}
                >
                  <Text
                    mono
                    color={progress.complete ? 'successText' : 'primaryText'}
                    style={styles.scanCountText}
                  >
                    {progress.scanned}/{progress.total}
                  </Text>
                </View>
              </View>
            </View>
            {progress.total > 0 && progress.total <= 12 ? (
              <View
                style={styles.segmentTrack}
                accessible
                accessibilityLabel={t('Handover scan progress {scanned} of {total}', {
                  scanned: progress.scanned,
                  total: progress.total,
                })}
              >
                {Array.from({ length: progress.total }, (_, idx) => (
                  <View
                    key={idx}
                    style={[
                      styles.segmentCell,
                      idx < progress.scanned ? styles.segmentCellVerified : styles.segmentCellPending,
                    ]}
                  />
                ))}
              </View>
            ) : (
              <ProgressMeter
                value={progress.total > 0 ? Math.round((progress.scanned / progress.total) * 100) : 0}
                tone={progress.complete ? 'success' : 'primary'}
                height={4}
                accessibilityLabel={t('Handover scan progress {scanned} of {total}', {
                  scanned: progress.scanned,
                  total: progress.total,
                })}
              />
            )}
          </View>

          {confirmAction?.reason === 'handover_issue_blocking' ? (
            <View style={styles.blockingNotice}>
              <Text variant="caption" color="dangerText">
                Confirm Handover is blocked by an open wrong or missing container issue. Verify and resolve that issue before confirming.
              </Text>
            </View>
          ) : null}

          {stop.containers.map((item) => {
            const label = displayCode(item.barcode);
            const isScanned = Boolean(scannedByContainerId[item.containerId]);
            return (
              <ManifestContainerRow
                key={item.containerId}
                label={label}
                productSummary={stop.containers.length === 1 ? jobMeta?.productSummary : undefined}
                isScanned={isScanned}
                reducedMotion={reducedMotion}
                styles={styles}
              />
            );
          })}

          {!progress.complete ? (
            <BarcodeScanField
              value={manualCode}
              onChangeText={(text) => {
                setManualCode(text);
                if (scanError) setScanError(null);
              }}
              onSubmit={() => {
                triggerHaptic('tap');
                applyScan(manualCode);
              }}
              error={scanError}
              disabled={!!busy}
            />
          ) : null}

          {scanError && onReportContainerProblem ? (
            <Button
              title="Report Wrong Container"
              variant="secondary"
              size="sm"
              disabled={!!busy}
              onPress={() =>
                onReportContainerProblem('WRONG_CONTAINER', progress.missingIds[0] || stop.containers[0]?.containerId)
              }
            />
          ) : null}

          {progress.complete && robotButtonReady ? (
            <View style={styles.robotButtonHint}>
              <Bot size={16} color={colors.successText} />
              <Text variant="caption" color="successText" fontWeight="600" style={styles.robotButtonHintText}>
                {t('All containers scanned. Press the button on the robot to confirm them all, or confirm here.')}
              </Text>
            </View>
          ) : null}

          {progress.complete ? (
            <ConfirmReadyEmphasis key="confirm-ready" reducedMotion={reducedMotion}>
              <Button
                title={t('Confirm Handover ({done}/{total})', { done: progress.scanned, total: progress.total })}
                variant="success"
                size="md"
                fullWidth
                icon={Check}
                loading={busy === 'confirm'}
                disabled={!!busy || !canConfirm}
                onPress={() => {
                  void handleConfirmAll();
                }}
              />
            </ConfirmReadyEmphasis>
          ) : (
            <Button
              title={t('Scan Container ({done}/{total})', { done: progress.scanned, total: progress.total })}
              variant="primary"
              size="md"
              fullWidth
              icon={ScanLine}
              disabled={!!busy}
              onPress={() => {
                triggerHaptic('tap');
                setScannerOpen(true);
              }}
            />
          )}

          {onReportContainerProblem && !scanError && progress.missingIds.length > 0 ? (
            <Pressable
              onPress={() => onReportContainerProblem('MISSING_CONTAINER', progress.missingIds[0])}
              disabled={!!busy}
              accessibilityRole="button"
              style={({ pressed }) => [styles.missingLink, pressed && { opacity: 0.7 }]}
            >
              <AlertTriangle size={14} color={colors.dangerText} />
              <Text variant="caption" color="dangerText" fontWeight="600">
                Report Missing Container
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {otherContainers.length > 0 ? (
        <View style={styles.otherSection}>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              setShowOtherContainers((prev) => !prev);
            }}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityState={{ expanded: showOtherContainers }}
            style={styles.otherHeader}
          >
            <View style={styles.otherHeaderLeft}>
              <Lock size={13} color={colors.textMuted} />
              <Text variant="caption" color="textSecondary" fontWeight="600">
                {otherContainers.length === 1
                  ? t('1 other container remaining onboard')
                  : t('{count} other containers remaining onboard', { count: otherContainers.length })}
              </Text>
            </View>
            <Text variant="caption" color="primaryText" fontWeight="600">
              {showOtherContainers ? t('Hide') : t('Show')}
            </Text>
          </Pressable>
          {showOtherContainers ? (
            <View style={styles.otherList}>
              {otherContainers.map((item) => (
                <View key={item.code} style={styles.otherRow}>
                  <Text variant="code" color="textPrimary" style={{ flex: 1 }}>{item.code}</Text>
                  <Text variant="caption" color="textSecondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {item.product !== 'Unknown Product' ? item.product : ''}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {error ? (
        <Text variant="caption" color="dangerText">
          {error}
        </Text>
      ) : null}

      {(canClaim || canBegin || canRelease) ? (
        <View style={styles.actionsRow}>
          {canClaim ? (
            <Button
              title={claimTitle}
              variant="primary"
              size="sm"
              loading={busy === 'claim'}
              disabled={!!busy}
              onPress={() => {
                void runAction('claim', () =>
                  claimHandoverStop(stop.jobId, stop.id, stop.moveId, stop.version),
                );
              }}
              style={styles.actionBtn}
            />
          ) : null}

          {canBegin ? (
            <Button
              title="Begin Handover"
              variant="primary"
              size="sm"
              loading={busy === 'begin'}
              disabled={!!busy}
              onPress={() => {
                void runAction('begin', () =>
                  beginHandoverStop(stop.jobId, stop.id, stop.moveId, stop.version),
                );
              }}
              style={styles.actionBtn}
            />
          ) : null}

          {canRelease ? (
            <Button
              title="Release"
              variant="secondary"
              size="sm"
              loading={busy === 'release'}
              disabled={!!busy}
              onPress={() => {
                void runAction('release', () =>
                  releaseHandoverStop(stop.jobId, stop.id, stop.moveId, stop.version),
                );
              }}
              style={styles.actionBtn}
            />
          ) : null}
        </View>
      ) : null}

      <Scanner
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        expect={['CONTAINER']}
        continuous={!progress.complete}
        title="Scan Handover Containers"
        manualLabel="Container Barcode"
        onScanResult={(barcode) => applyScan(barcode)}
      />
    </Card>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
    },
    headerStatusGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 0,
    },
    statusIndicator: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    statusIndicatorDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      flexShrink: 0,
    },
    titleBlock: {
      gap: 4,
    },
    placeTitle: {
      fontSize: 17,
      lineHeight: 22,
      letterSpacing: -0.3,
    },
    cardContentWithAccent: {
      position: 'relative',
      paddingLeft: 18,
    },
    priorityAccentBar: {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      width: 3.5,
    },
    jobMetaInline: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 10,
      marginTop: 2,
    },
    jobMetaPiece: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      flexShrink: 1,
      minWidth: 0,
    },
    containerStrip: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    containerStripBody: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    containerStripHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    containerPrimaryCluster: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    extraCountChip: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 6,
      backgroundColor: colors.surfaceMuted,
    },
    extraCountText: {
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
    },
    monoText: {
      fontFamily: typography.fontMono,
      fontWeight: '600',
    },
    tabularNums: {
      fontVariant: ['tabular-nums'],
    },
    statusGroup: {
      gap: 4,
    },
    deadlineRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginTop: 2,
    },
    deadlineMeta: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    deadlineText: {
      flex: 1,
      minWidth: 0,
    },
    extendChip: {
      minHeight: 36,
      paddingHorizontal: 10,
      borderRadius: radii.pill,
      borderWidth: 1,
      borderColor: colors.primaryBorder,
      backgroundColor: colors.primaryLight,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    extendChipPressed: {
      opacity: 0.78,
    },
    extendChipDisabled: {
      opacity: 0.5,
    },
    confirmSection: {
      gap: 10,
      paddingTop: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    scanHeaderBlock: {
      gap: 6,
    },
    scanHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    scanHeaderRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
    },
    segmentTrack: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    segmentCell: {
      flex: 1,
      height: 5,
      borderRadius: 3,
    },
    segmentCellVerified: {
      backgroundColor: colors.success,
    },
    segmentCellPending: {
      backgroundColor: colors.surfaceMuted,
    },
    scanHeaderEyebrow: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    scanCountPill: {
      minWidth: 38,
      height: 20,
      paddingHorizontal: 7,
      borderRadius: radii.pill,
      borderWidth: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scanCountPillActive: {
      backgroundColor: colors.primaryLight,
      borderColor: colors.primaryBorder,
    },
    scanCountPillDone: {
      backgroundColor: colors.successBg,
      borderColor: colors.successBorder,
    },
    scanCountText: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    blockingNotice: {
      padding: 10,
      borderRadius: radii.sm,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
      backgroundColor: colors.dangerBg,
    },
    manifestRow: {
      position: 'relative',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      paddingVertical: 4,
      paddingHorizontal: 6,
      marginHorizontal: -6,
      borderRadius: radii.sm,
      overflow: 'hidden',
    },
    manifestFlashWash: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      borderRadius: radii.sm,
      backgroundColor: 'rgba(34, 197, 94, 0.16)',
    },
    robotButtonHint: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 6,
    },
    robotButtonHintText: {
      flex: 1,
    },
    missingLink: {
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
    },
    otherSection: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingTop: 8,
      gap: 6,
    },
    otherHeader: {
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    otherHeaderLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flex: 1,
      minWidth: 0,
    },
    otherList: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.sm,
      padding: 8,
      gap: 6,
    },
    otherRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    actionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    actionBtn: {
      flexGrow: 1,
      minWidth: 120,
    },
  });
