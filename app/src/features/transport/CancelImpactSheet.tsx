import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Check, X } from 'lucide-react-native';
import { ApiError, cancelTransportRequest, getCancelPreview, getTransportRequest, getUserErrorMessage } from '../../shared/api';
import { localizeServerMessage, t } from '../../shared/i18n';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { Button, StatusPill, Text, TextField } from '../../shared/ui';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { triggerHaptic } from '../../shared/utils/haptics';
import { didCancelTakeEffect, isUncertainCancelFailure, newIdempotencyKey } from './cancellationData';
import { displayCode } from '../../shared/displayCode';

interface CancelImpactSheetProps {
  requestId: string;
  requestCode: string;
  onClose: () => void;
  onCancelled: () => void;
}

function englishReasonLabel(code: string): string {
  return code
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((part, idx) => (idx === 0 ? part[0].toUpperCase() + part.slice(1) : part))
    .join(' ');
}

function formatReasonCode(code: string): string {
  const translated = t(code);
  if (translated !== code) return translated;
  return englishReasonLabel(code);
}

function orderReasonCodes(codes: string[]): string[] {
  const primary = codes.filter(code => code !== 'OTHER');
  const other = codes.filter(code => code === 'OTHER');
  return [...primary, ...other];
}

/**
 * TRN-03 Cancel Impact Preview on the phone: delivered stays delivered, cargo on a robot is stopped and then delivered or
 * unloaded by scan. Optionally only some containers not picked up yet. The server checks everything again on confirm.
 */
export function CancelImpactSheet({ requestId, requestCode, onClose, onCancelled }: CancelImpactSheetProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey());
  const [reasonCode, setReasonCode] = useState('OPERATOR_REQUESTED');
  const [reason, setReason] = useState('');
  const [onlySome, setOnlySome] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preview = useQuery({ queryKey: ['cancel-preview', requestId], queryFn: () => getCancelPreview(requestId) });
  const data = preview.data;
  const cancellable = data?.details.filter(detail => detail.canCancelAlone) ?? [];
  const orderedReasonCodes = data ? orderReasonCodes(data.reasonCodes) : [];
  const needsCustomNote = reasonCode === 'OTHER';
  const effectiveReason = needsCustomNote ? reason.trim() : englishReasonLabel(reasonCode);
  const canSubmit = !!data?.canCancel && effectiveReason.length > 0 && (!onlySome || chosen.length > 0) && !busy;

  const safetyParts: string[] = [];
  if (data) {
    if (data.delivered > 0) {
      safetyParts.push(t('Delivered containers are unaffected.'));
    }
    if (data.onRobot > 0 || data.jobs.some(job => Boolean(job.robotCode))) {
      safetyParts.push(t('Not an E-stop — use the physical E-stop for safety stops.'));
    }
  }
  const safetyNoteText = safetyParts.join(' ');

  const mountedRef = useRef(true);
  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  const prevRequestIdRef = useRef(requestId);
  useEffect(() => {
    if (prevRequestIdRef.current === requestId) return;
    prevRequestIdRef.current = requestId;
    setIdempotencyKey(newIdempotencyKey());
    setReasonCode('OPERATOR_REQUESTED');
    setReason('');
    setOnlySome(false);
    setChosen([]);
    setError(null);
  }, [requestId]);

  const rotateKey = () => setIdempotencyKey(newIdempotencyKey());

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const selectedDetailIds = onlySome ? chosen : undefined;
    try {
      await cancelTransportRequest(requestId, effectiveReason, {
        reasonCode,
        idempotencyKey,
        detailIds: selectedDetailIds,
      });
      if (mountedRef.current) onCancelled();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
        if (mountedRef.current) rotateKey();
      } else if (isUncertainCancelFailure(failure)) {
        try {
          const latest = await getTransportRequest(requestId);
          if (didCancelTakeEffect(latest, selectedDetailIds)) {
            if (mountedRef.current) onCancelled();
            return;
          }
        } catch {
          // Fall through and surface the original failure if status reconciliation fails.
        }
      }
      if (mountedRef.current) {
        setError(getUserErrorMessage(failure, 'The request could not be cancelled.'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <BottomSheet autoHeight dismissible={!busy} onClose={onClose} accessibilityLabel={t('Cancel {code}', { code: requestCode })}>
      <View style={styles.sheetWrap}>
        <View style={styles.sheetHeader}>
          <View style={styles.headerMeta}>
            <Text variant="title" numberOfLines={1}>
              Cancel Request
            </Text>
            <Text variant="code" color="textSecondary" numberOfLines={1} style={styles.tabularNums}>
              {requestCode}
            </Text>
          </View>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onClose();
            }}
            disabled={busy}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Keep The Request')}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.closeBtnPressed, busy && styles.disabled]}
          >
            <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
          </Pressable>
        </View>

        <View style={styles.headerDivider} />

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.body}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {preview.isPending ? (
            <View style={styles.loadingWrap}>
              <ActivityIndicator color={colors.textSecondary} />
            </View>
          ) : null}

          {preview.isError ? (
            <View style={styles.dangerCallout}>
              <Text variant="body" color="dangerText" accessibilityRole="alert">
                {getUserErrorMessage(preview.error, 'The preview could not be loaded.')}
              </Text>
              <Button
                title="Retry"
                variant="secondary"
                size="sm"
                onPress={() => {
                  void preview.refetch();
                }}
              />
            </View>
          ) : null}

          {data ? (
            <>
              <View style={styles.metricsBar}>
                <MetricCell value={data.totalContainers} label={t('Containers')} styles={styles} />
                <View style={styles.metricDivider} />
                <MetricCell value={data.delivered} label={t('Delivered')} styles={styles} />
                <View style={styles.metricDivider} />
                <MetricCell value={data.onRobot} label={t('On robot')} styles={styles} warn={data.onRobot > 0} />
                <View style={styles.metricDivider} />
                <MetricCell value={data.notPickedUp} label={t('Unpicked')} styles={styles} />
              </View>

              {data.jobs.length > 0 ? (
                <View style={styles.groupedSurface}>
                  {data.jobs.map((job, idx) => (
                    <React.Fragment key={job.jobId}>
                      {idx > 0 ? <View style={styles.insetDivider} /> : null}
                      <View style={styles.jobRow}>
                        <View style={styles.robotPill}>
                          <Text mono color="textPrimary" numberOfLines={1} style={styles.robotPillText}>
                            {job.robotCode ?? t('No Robot Yet')}
                          </Text>
                        </View>
                        <Text variant="caption" color="textSecondary" style={[styles.tabularNums, styles.jobRowMeta]}>
                          {job.onRobot > 0
                            ? t('Carrying {onRobot} of {total}', { onRobot: job.onRobot, total: job.total })
                            : job.delivered > 0
                              ? t('Delivered {delivered} of {total}', { delivered: job.delivered, total: job.total })
                              : t('Not picked up ({total})', { total: job.total })}
                          {job.robotCode && !job.robotOnline ? ` · ${t('Offline')}` : ''}
                        </Text>
                      </View>
                    </React.Fragment>
                  ))}
                </View>
              ) : null}

              {data.onRobot > 0 ? (
                <View style={styles.warnCallout}>
                  <AlertTriangle size={16} color={colors.warningText} strokeWidth={2} style={styles.calloutIcon} />
                  <Text variant="caption" color="warningText" style={styles.flexOne}>
                    {t('Robots with cargo will stop. Deliver remaining cargo or unload by scan.')}
                  </Text>
                </View>
              ) : null}

              {!data.canCancel ? (
                <View style={styles.dangerCallout}>
                  <Text variant="body" color="dangerText" accessibilityRole="alert">
                    {data.cannotCancelReason
                      ? localizeServerMessage(data.cannotCancelReason, data.cannotCancelReason.replace(/_/g, ' '))
                      : t('This request cannot be cancelled now.')}
                  </Text>
                </View>
              ) : null}

              {data.canCancel && cancellable.length > 0 && data.details.length > 1 ? (
                <View style={styles.groupedSurface}>
                  <Pressable
                    style={({ pressed }) => [styles.checkRow, pressed && styles.rowPressed]}
                    onPress={() => {
                      triggerHaptic('tap');
                      setOnlySome(!onlySome);
                      rotateKey();
                    }}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: onlySome }}
                  >
                    <View style={[styles.checkbox, onlySome && styles.checkboxChecked]}>
                      {onlySome ? <Check size={13} strokeWidth={2.6} color={colors.darkActionText} /> : null}
                    </View>
                    <Text variant="bodyMedium" fontWeight="600" style={styles.flexOne}>
                      {t('Cancel selected unpicked containers')}
                    </Text>
                  </Pressable>

                  {onlySome
                    ? data.details.map((detail) => {
                        const on = chosen.includes(detail.detailId);
                        return (
                          <React.Fragment key={detail.detailId}>
                            <View style={styles.insetDivider} />
                            <Pressable
                              disabled={!detail.canCancelAlone}
                              style={({ pressed }) => [
                                styles.checkRow,
                                pressed && detail.canCancelAlone && styles.rowPressed,
                                !detail.canCancelAlone && styles.disabled,
                              ]}
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: on, disabled: !detail.canCancelAlone }}
                              onPress={() => {
                                triggerHaptic('tap');
                                setChosen((current) =>
                                  on ? current.filter((id) => id !== detail.detailId) : [...current, detail.detailId],
                                );
                                rotateKey();
                              }}
                            >
                              <View style={[styles.checkbox, on && styles.checkboxChecked]}>
                                {on ? <Check size={13} strokeWidth={2.6} color={colors.darkActionText} /> : null}
                              </View>
                              <View style={styles.flexOne}>
                                <Text variant="code" fontWeight="600" style={styles.tabularNums} numberOfLines={1}>
                                  {displayCode(detail.containerBarcode)}
                                </Text>
                                {!detail.canCancelAlone && detail.cannotCancelAloneReason ? (
                                  <Text variant="caption" color="textSecondary" numberOfLines={2}>
                                    {localizeServerMessage(
                                      detail.cannotCancelAloneReason,
                                      detail.cannotCancelAloneReason.replace(/_/g, ' '),
                                    )}
                                  </Text>
                                ) : null}
                              </View>
                              <StatusPill status={detail.jobContainerStatus ?? detail.detailStatus} size="sm" />
                            </Pressable>
                          </React.Fragment>
                        );
                      })
                    : null}
                </View>
              ) : null}

              {data.canCancel ? (
                <>
                  <View style={styles.sectionBlock}>
                    <Text variant="label" color="textMuted" style={styles.reasonLabel}>
                      {t('Reason')}
                    </Text>
                    <View style={styles.chips}>
                      {orderedReasonCodes.map((code) => {
                        const selected = code === reasonCode;
                        return (
                          <Pressable
                            key={code}
                            disabled={busy}
                            onPress={() => {
                              triggerHaptic('tap');
                              setReasonCode(code);
                              if (error) setError(null);
                            }}
                            style={({ pressed }) => [
                              styles.chip,
                              selected && styles.chipSelected,
                              pressed && styles.pressed,
                            ]}
                            accessibilityRole="radio"
                            accessibilityState={{ selected }}
                          >
                            <Text
                              variant="caption"
                              fontWeight={selected ? '600' : '500'}
                              color={selected ? colors.darkActionText : colors.textPrimary}
                            >
                              {formatReasonCode(code)}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  {needsCustomNote ? (
                    <TextField
                      label="Reason Details"
                      value={reason}
                      onChangeText={(next) => {
                        setReason(next);
                        if (error) setError(null);
                      }}
                      placeholder="Describe the reason for cancellation…"
                      multiline
                      maxLength={500}
                      editable={!busy}
                    />
                  ) : null}
                </>
              ) : null}

              {safetyNoteText ? (
                <Text variant="caption" color="textMuted" style={styles.safetyNote}>
                  {safetyNoteText}
                </Text>
              ) : null}
            </>
          ) : null}

          {error ? (
            <View style={styles.dangerCallout}>
              <Text variant="body" color="dangerText" accessibilityRole="alert">
                {error}
              </Text>
            </View>
          ) : null}
        </ScrollView>

        <View style={styles.stickyFooter}>
          <Button
            title={
              onlySome
                ? chosen.length === 0
                  ? 'Select Containers to Cancel'
                  : chosen.length === 1
                    ? t('Cancel 1 Container')
                    : t('Cancel {count} Containers', { count: chosen.length })
                : 'Cancel Request'
            }
            variant="danger"
            size="lg"
            onPress={submit}
            loading={busy}
            disabled={!canSubmit}
            fullWidth
          />
        </View>
      </View>
    </BottomSheet>
  );
}

function MetricCell({
  value,
  label,
  styles,
  warn = false,
}: {
  value: number;
  label: string;
  styles: ReturnType<typeof createStyles>;
  warn?: boolean;
}) {
  return (
    <View style={[styles.metricCell, warn && styles.metricCellWarn]}>
      <Text display="bold" color={warn ? 'warningText' : 'textPrimary'} style={[styles.metricValue, styles.tabularNums]}>
        {value}
      </Text>
      <Text variant="caption" color={warn ? 'warningText' : 'textMuted'} numberOfLines={1} style={styles.metricLabel}>
        {label}
      </Text>
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    sheetWrap: { flexShrink: 1 },
    flexOne: { flex: 1, minWidth: 0 },
    tabularNums: { fontVariant: ['tabular-nums'] },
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
    scroll: { flexGrow: 0, flexShrink: 1 },
    body: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 20, gap: 14 },
    loadingWrap: { paddingVertical: 24, alignItems: 'center' },
    metricsBar: {
      flexDirection: 'row',
      alignItems: 'stretch',
      borderRadius: radii.lg,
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
      paddingVertical: 11,
      paddingHorizontal: 4,
      gap: 3,
    },
    metricValue: {
      fontSize: 20,
      lineHeight: 24,
      letterSpacing: -0.45,
    },
    metricLabel: {
      fontSize: 9.5,
      lineHeight: 12,
      fontWeight: '700',
      letterSpacing: 0.6,
      textTransform: 'uppercase',
    },
    metricCellWarn: { backgroundColor: colors.warningBg },
    metricDivider: { width: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    groupedSurface: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    insetDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.rowSeparator, marginLeft: 16 },
    jobRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      minHeight: 46,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    robotPill: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 7,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      flexShrink: 1,
    },
    robotPillText: {
      fontSize: 12,
      lineHeight: 16,
      fontWeight: '700',
    },
    jobRowMeta: {
      flexShrink: 1,
      textAlign: 'right',
    },
    reasonLabel: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    warnCallout: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 10,
      padding: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.warningBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.warningBorder,
    },
    calloutIcon: { marginTop: 1, flexShrink: 0 },
    dangerCallout: {
      padding: 12,
      gap: 8,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.dangerBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder,
    },
    checkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 48,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    rowPressed: { backgroundColor: colors.surfaceSubtle },
    checkbox: {
      width: 20,
      height: 20,
      borderRadius: 6,
      borderWidth: 1.5,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    checkboxChecked: {
      backgroundColor: colors.darkAction,
      borderColor: colors.darkAction,
    },
    sectionBlock: { gap: 8 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: {
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 9,
      borderRadius: radii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      justifyContent: 'center',
    },
    chipSelected: {
      backgroundColor: colors.darkAction,
      borderColor: colors.darkAction,
    },
    safetyNote: { lineHeight: 18 },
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
