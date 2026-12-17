import React, { useEffect, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import {
  AlertTriangle,
  Check,
  X,
} from 'lucide-react-native';
import { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { BarcodeScanField, Button, StatusPill, Text, TextField } from '../../shared/ui';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { useModalSlot } from '../../shared/ui/useModalSlot';
import { toast } from '../../shared/context/ToastContext';
import { t } from '../../shared/i18n';
import { triggerHaptic } from '../../shared/utils/haptics';
import { ApiError, confirmHandover, failJobContainer, getContainerByBarcode } from '../../shared/api';
import type { PutawayReason } from '../../shared/api/executionApi';
import type { JobDetailResponse, JobStatus, JobStepResponse } from '../../shared/types/contracts';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { handoverStatus } from './handoverData';
import { classifyCode } from '../../shared/scan/scanCodes';
import { problemsFor } from '../../shared/containerProblems';
import { ProblemCodeChips } from '../../shared/components/ProblemCodeChips';

interface OtherContainerInfo {
  code: string;
  slot: string;
}

interface VerifyModalProps {
  visible: boolean;
  targetContainer?: string;
  targetContainerId?: string;
  jobStepId?: string;
  step?: JobStepResponse;
  jobStatus?: JobStatus;
  robotCode?: string;
  location?: string;
  targetShelf?: string;
  productName?: string;
  quantity?: number;
  initialMismatch?: boolean;
  initialBarcodeInput?: string;
  otherContainers?: OtherContainerInfo[];
  isBulkMode?: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  onSuccess: (code: string, updatedJob?: JobDetailResponse | null, outcome?: 'verified' | 'failed') => void;
  onReportIssue: (mismatch?: boolean) => void;
  onRefreshJob: () => Promise<JobDetailResponse>;
}

const PUTAWAY_REASON_LABEL: Record<PutawayReason, string> = {
  SHELF_FULL: 'Shelf full',
  LEVEL_FULL: 'Level full',
  SHELF_BLOCKED: 'Shelf blocked',
};

export function VerifyModal({
  visible,
  targetContainer = '',
  targetContainerId,
  jobStepId,
  step,
  jobStatus,
  robotCode = 'Unassigned',
  location = 'Unknown Location',
  targetShelf = 'Unknown Destination',
  productName = '',
  quantity = 1,
  initialMismatch = false,
  initialBarcodeInput = '',
  otherContainers = [],
  isBulkMode = false,
  onClose,
  onDismiss,
  onSuccess,
  onReportIssue,
  onRefreshJob,
}: VerifyModalProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [barcodeInput, setBarcodeInput] = useState(initialBarcodeInput);
  const [mismatch, setMismatch] = useState(initialMismatch);
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [submittingMode, setSubmittingMode] = useState<'confirm' | 'fail' | null>(null);
  const isSubmitting = submittingMode !== null;
  const [failError, setFailError] = useState<string | null>(null);
  const [failReason, setFailReason] = useState<string | null>(null);
  const [failCode, setFailCode] = useState<string[]>([]);
  // N7: at a shelf drop-off the person may scan the shelf; when the planned shelf is full, the one they used + why.
  const [shelfOpen, setShelfOpen] = useState(false);
  const [shelfCode, setShelfCode] = useState('');
  const [shelfLevel, setShelfLevel] = useState('');
  const [shelfReason, setShelfReason] = useState<PutawayReason | null>(null);
  const [isShelfScannerOpen, setIsShelfScannerOpen] = useState(false);
  const isDropoff = step?.operationCode === 'DROPOFF_CONFIRM';
  const submissionVersion = useRef(0);
  const submissionPending = useRef(false);
  const status = handoverStatus(step, jobStatus);
  const handoverProblems = problemsFor('HANDOVER');
  const needsCustomFailNote = failCode.includes('OTHER');
  const desiredModal: 'sheet' | 'container_scan' | 'shelf_scan' | null = !visible
    ? null
    : isScannerOpen
      ? 'container_scan'
      : isShelfScannerOpen
        ? 'shelf_scan'
        : 'sheet';
  const modalSlot = useModalSlot(desiredModal);
  const handleModalDismiss = () => {
    modalSlot.notifyDismissed();
    if (!visible) onDismiss?.();
  };

  useEffect(() => {
    submissionVersion.current++;
    submissionPending.current = false;
    if (visible) {
      setVerificationError(null);
      setBarcodeInput(initialBarcodeInput);
      setMismatch(initialMismatch);
      setSubmittingMode(null);
      setFailError(null);
      setFailReason(null);
      setFailCode([]);
      setShelfOpen(false);
      setShelfCode('');
      setShelfLevel('');
      setShelfReason(null);
      setIsShelfScannerOpen(false);
    }
    return () => { submissionVersion.current++; };
  }, [visible, jobStepId, initialMismatch, initialBarcodeInput]);

  useEffect(() => {
    if (!status.canConfirm) {
      submissionVersion.current++; submissionPending.current = false;
      setSubmittingMode(null); setIsScannerOpen(false); setIsShelfScannerOpen(false); setMismatch(false);
    }
  }, [status.canConfirm]);

  const handleVerify = async (codeToVerify?: string) => {
    const raw = (codeToVerify ?? barcodeInput).trim();
    if (!raw || isSubmitting || submissionPending.current || !status.canConfirm) return;
    const code = classifyCode(raw)?.code ?? raw;
    setVerificationError(null);

    if (isDropoff && shelfOpen && shelfReason && !shelfCode.trim()) {
      setVerificationError(t('Scan or enter the shelf label where you placed the container.'));
      return;
    }

    if (code.toUpperCase() === targetContainer.toUpperCase() || code.toUpperCase() === targetContainerId?.toUpperCase()) {
      const attempt = ++submissionVersion.current;
      submissionPending.current = true;
      setSubmittingMode('confirm');
      setFailError(null);
      try {
        if (!jobStepId || !targetContainerId) throw new Error('No waiting handover step is available. Refresh the job.');
        const targetIsUuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(targetContainerId || '');
        const resolved = targetIsUuid ? null : await getContainerByBarcode(code);
        if (attempt !== submissionVersion.current) return;
        const resolvedContainerId = targetIsUuid ? targetContainerId! : resolved?.id || targetContainerId || code;
        // containerId carries only the UUID; what was scanned goes as scannedBarcode and the server compares it too.
        const level = Number.parseInt(shelfLevel, 10);
        const res = await confirmHandover({
          jobStepId,
          scannedContainerBarcode: code,
          containerId: resolvedContainerId,
          note: `Handover confirmed for ${code} on ${robotCode}`,
          ...(isDropoff && shelfOpen && shelfCode.trim() ? {
            locationCode: shelfCode.trim(),
            levelNo: Number.isFinite(level) && level >= 1 ? level : null,
            putawayReason: shelfReason,
          } : {}),
        });
        if (attempt !== submissionVersion.current) return;
        triggerHaptic('success');
        setMismatch(false);
        toast.success(`Payload ${code} verified. Handover completed.`);
        onSuccess(code, res && 'status' in res && res.id ? res as JobDetailResponse : null, 'verified');
      } catch (err: any) {
        if (attempt !== submissionVersion.current) return;
        setVerificationError(err?.message || 'Handover confirmation failed');
        if (
          err instanceof ApiError &&
          (err.status === 0 ||
            err.status >= 500 ||
            ['job_not_running', 'job_step_not_waiting'].includes(err.code || ''))
        ) {
          try { await onRefreshJob(); } catch { /* Keep the original confirmation error visible. */ }
        }
      } finally {
        if (attempt === submissionVersion.current) { submissionPending.current = false; setSubmittingMode(null); }
      }
    } else {
      triggerHaptic('error');
      setMismatch(true);
    }
  };

  const handleScannerResult = (scanned: string) => {
    triggerHaptic('tap');
    setIsScannerOpen(false);
    setBarcodeInput(scanned);
    handleVerify(scanned);
  };

  const effectiveFailReason = needsCustomFailNote
    ? (failReason ?? '').trim()
    : (handoverProblems.find((problem) => problem.code === failCode[0])?.label ?? failCode[0] ?? '');
  const canFailSubmit =
    Boolean(failCode.length) && (!needsCustomFailNote || Boolean(effectiveFailReason)) && !isSubmitting;

  return (
    <>
      <BottomSheet
        visible={modalSlot.active === 'sheet'}
        onClose={onClose}
        dismissible={!isSubmitting}
        onDismiss={handleModalDismiss}
        accessibilityLabel="Confirm handover"
        autoHeight
      >
      {!mismatch ? (
        <ScrollView
          style={styles.sheetScroll}
          contentContainerStyle={styles.sheetContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* 2-line Header */}
          <View style={styles.headerRow}>
            <View style={styles.headerTitleCol}>
              <Text variant="headline">
                {isBulkMode ? 'Confirm Batch Handover' : 'Confirm Handover'}
              </Text>
              <Text variant="caption" color="textSecondary">
                {robotCode} · {location}
              </Text>
            </View>
            <View style={styles.headerRight}>
              <StatusPill
                status={status.completed ? 'COMPLETED' : 'WAITING'}
                label={status.completed ? 'Completed' : 'Waiting'}
                size="sm"
              />
              <Pressable
                onPress={onClose}
                disabled={isSubmitting}
                accessibilityRole="button"
                accessibilityLabel="Close verification"
                style={({ pressed }) => [styles.closeBtn, pressed && { opacity: 0.7 }]}
              >
                <X size={18} color={colors.foregroundStrong} />
              </Pressable>
            </View>
          </View>

          {!status.canConfirm ? (
            <View style={[styles.handoverStatus, status.completed && styles.handoverCompleted]} accessibilityLiveRegion="polite">
              <Text variant="bodyMedium" color={status.completed ? 'successText' : 'textPrimary'}>
                {status.message}
              </Text>
            </View>
          ) : null}

          {/* Target Container Block */}
          <View style={styles.targetCard}>
            <View style={styles.targetCodeRow}>
              <Text variant="title" style={styles.targetCode}>
                {targetContainer}
              </Text>
              <Text variant="caption" color="textSecondary">
                {targetShelf}
              </Text>
            </View>
            {productName ? (
              <Text variant="caption" color="textSecondary">
                {quantity ? `${quantity} × ` : ''}{productName}
              </Text>
            ) : null}
          </View>

          {/* Barcode Scan & Input */}
          {status.canConfirm ? (
            <BarcodeScanField
              value={barcodeInput}
              onChangeText={(val) => {
                setBarcodeInput(val);
                if (mismatch) setMismatch(false);
                if (verificationError) setVerificationError(null);
              }}
              onSubmit={() => handleVerify()}
              onOpenScanner={() => setIsScannerOpen(true)}
              showVerifyButton={false}
              error={verificationError}
              disabled={isSubmitting}
            />
          ) : verificationError && !status.completed ? (
            <Text variant="body" color={colors.dangerText}>{verificationError}</Text>
          ) : null}

          {/* N7: Optional putaway shelf scan & alternate-shelf reason */}
          {status.canConfirm && isDropoff ? (
            !shelfOpen ? (
              <Button
                title="Shelf full or scan the shelf"
                variant="outline"
                onPress={() => setShelfOpen(true)}
                size="md"
                fullWidth
              />
            ) : (
              <View style={styles.shelfSection}>
                <Text variant="bodyMedium" fontWeight="700">
                  Shelf where you put the container
                </Text>
                <Text variant="caption" color="textSecondary">
                  Scan the shelf label. Another shelf than the planned one is refused unless you say why the planned place could not take it.
                </Text>
                <BarcodeScanField
                  label="Shelf label"
                  value={shelfCode}
                  onChangeText={(val) => {
                    setShelfCode(val);
                    if (verificationError) setVerificationError(null);
                  }}
                  onSubmit={() => undefined}
                  onOpenScanner={() => setIsShelfScannerOpen(true)}
                  placeholder={targetShelf}
                  showVerifyButton={false}
                  disabled={isSubmitting}
                />
                <TextField
                  placeholder="Level (empty: the planned level)"
                  value={shelfLevel}
                  onChangeText={(val) => setShelfLevel(val.replace(/[^0-9]/g, ''))}
                  keyboardType="number-pad"
                  editable={!isSubmitting}
                />
                <Text variant="caption" color="textSecondary">
                  Why not the planned place?
                </Text>
                <View style={styles.shelfReasonRow}>
                  {(['SHELF_FULL', 'LEVEL_FULL', 'SHELF_BLOCKED'] as PutawayReason[]).map((reason) => (
                    <Button
                      key={reason}
                      title={PUTAWAY_REASON_LABEL[reason]}
                      variant={shelfReason === reason ? 'primary' : 'outline'}
                      size="sm"
                      disabled={isSubmitting}
                      onPress={() => setShelfReason(shelfReason === reason ? null : reason)}
                    />
                  ))}
                </View>
                <Button
                  title="Do not scan the shelf"
                  variant="ghost"
                  size="sm"
                  disabled={isSubmitting}
                  onPress={() => {
                    setShelfOpen(false);
                    setShelfCode('');
                    setShelfLevel('');
                    setShelfReason(null);
                  }}
                />
              </View>
            )
          ) : null}

          {/* Primary Action */}
          {status.canConfirm ? (
            <Button
              title={submittingMode === 'confirm' ? 'Confirming…' : 'Confirm Handover'}
              variant="primary"
              onPress={() => handleVerify()}
              disabled={!barcodeInput.trim() || isSubmitting}
              loading={submittingMode === 'confirm'}
              icon={Check}
              size="lg"
              fullWidth
            />
          ) : (
            <Button title="Close" onPress={onClose} size="lg" fullWidth />
          )}

          {/* Secondary Actions */}
          {status.canConfirm ? (
            <View style={styles.secondaryRow}>
              <Button
                title="Report Issue"
                variant="ghost"
                size="sm"
                icon={AlertTriangle}
                onPress={() => onReportIssue(false)}
                style={styles.secondaryBtn}
              />
              {jobStepId && targetContainerId ? (
                <Button
                  title={failReason !== null ? 'Cancel Failure' : 'Mark Failed'}
                  variant="ghost"
                  size="sm"
                  onPress={() => setFailReason((prev) => (prev === null ? '' : null))}
                  style={styles.secondaryBtn}
                />
              ) : null}
            </View>
          ) : null}

          {status.canConfirm && jobStepId && targetContainerId && failReason !== null ? (
            <View style={styles.failSection}>
              <ProblemCodeChips
                problems={handoverProblems}
                selected={failCode}
                onChange={(next) => {
                  setFailCode(next);
                  if (failError) setFailError(null);
                }}
                tone="danger"
                disabled={isSubmitting}
              />
              {needsCustomFailNote ? (
                <TextField
                  label="Reason"
                  placeholder="Describe the issue…"
                  value={failReason}
                  onChangeText={(next) => {
                    setFailReason(next);
                    if (failError) setFailError(null);
                  }}
                  editable={!isSubmitting}
                />
              ) : null}
              {failError ? (
                <Text variant="caption" color="dangerText" accessibilityRole="alert">
                  {failError}
                </Text>
              ) : null}
              <Button
                title={submittingMode === 'fail' ? 'Reporting…' : 'Confirm Container Failure'}
                variant="danger"
                disabled={!canFailSubmit}
                loading={submittingMode === 'fail'}
                onPress={() => {
                  if (submissionPending.current || isSubmitting) return;
                  const attempt = ++submissionVersion.current;
                  submissionPending.current = true;
                  setSubmittingMode('fail');
                  setFailError(null);
                  failJobContainer(jobStepId, targetContainerId, effectiveFailReason, failCode[0])
                    .then((res) => {
                      if (attempt !== submissionVersion.current) return;
                      toast.success('Container reported failed. The job goes on without it.');
                      setFailReason(null);
                      setFailCode([]);
                      setFailError(null);
                      onSuccess(
                        targetContainer ?? '',
                        res && 'status' in res && res.id ? (res as unknown as JobDetailResponse) : null,
                        'failed',
                      );
                    })
                    .catch(async (err: unknown) => {
                      if (attempt !== submissionVersion.current) return;
                      const message = err instanceof Error ? err.message : 'The report failed';
                      setFailError(message || 'The report failed');
                      if (err instanceof ApiError && (err.status === 0 || err.status >= 500 || ['job_not_running', 'job_step_not_waiting'].includes(err.code || ''))) {
                        try { await onRefreshJob(); } catch { /* Keep the original failure error visible. */ }
                      }
                    })
                    .finally(() => {
                      if (attempt === submissionVersion.current) {
                        submissionPending.current = false;
                        setSubmittingMode(null);
                      }
                    });
                }}
                size="md"
                fullWidth
              />
            </View>
          ) : null}
        </ScrollView>
      ) : (
        /* Barcode Mismatch View */
        <View style={styles.mismatchContainer}>
          <View style={styles.headerRow}>
            <View style={styles.headerTitleCol}>
              <Text variant="headline" color="dangerText">
                Barcode Mismatch
              </Text>
              <Text variant="caption" color="textSecondary">
                {targetShelf}
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close verification"
              style={({ pressed }) => [styles.closeBtn, pressed && { opacity: 0.7 }]}
            >
              <X size={18} color={colors.foregroundStrong} />
            </Pressable>
          </View>

          <View style={styles.comparisonGrid}>
            <View style={styles.comparisonCol}>
              <Text variant="caption" color="textSecondary">Expected</Text>
              <Text variant="bodyMedium" style={styles.comparisonCode}>{targetContainer}</Text>
            </View>
            <View style={[styles.comparisonCol, styles.comparisonColRight]}>
              <Text variant="caption" color="dangerText">Scanned</Text>
              <Text variant="bodyMedium" color="dangerText" style={styles.comparisonCode}>
                {barcodeInput || '—'}
              </Text>
            </View>
          </View>

          <View style={styles.mismatchActions}>
            <Button
              title="Scan Again"
              variant="primary"
              onPress={() => {
                setMismatch(false);
                setBarcodeInput('');
              }}
              size="lg"
              fullWidth
            />
            <Button
              title="Report Wrong Container"
              variant="secondary"
              onPress={() => onReportIssue(true)}
              icon={AlertTriangle}
              size="md"
              fullWidth
            />
          </View>
        </View>
      )}
    </BottomSheet>
    <BarcodeScannerHUD
      visible={modalSlot.active === 'container_scan'}
      targetBarcode={targetContainer}
      expect={['CONTAINER']}
      onClose={() => setIsScannerOpen(false)}
      onDismiss={handleModalDismiss}
      onScanResult={handleScannerResult}
    />
    <BarcodeScannerHUD
      visible={modalSlot.active === 'shelf_scan'}
      targetBarcode={targetShelf}
      expect={['LOCATION']}
      onClose={() => setIsShelfScannerOpen(false)}
      onDismiss={handleModalDismiss}
      onScanResult={(scanned) => {
        triggerHaptic('tap');
        setIsShelfScannerOpen(false);
        setShelfCode(scanned);
      }}
    />
    </>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  handoverStatus: {
    backgroundColor: colors.surfaceSubtle,
    borderRadius: radii.md,
    padding: 12,
  },
  handoverCompleted: {
    backgroundColor: colors.successBg,
  },
  sheetScroll: {
    flexGrow: 0,
  },
  sheetContent: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 16,
    gap: 14,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  headerTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceSubtle,
  },
  targetCard: {
    backgroundColor: colors.surfaceSubtle,
    borderRadius: radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: 14,
    gap: 4,
  },
  targetCodeRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  targetCode: {
    fontWeight: '700',
    fontSize: 20,
    fontFamily: typography.fontMono,
    fontVariant: ['tabular-nums'],
  },
  secondaryRow: {
    flexDirection: 'row',
    gap: 8,
  },
  secondaryBtn: {
    flex: 1,
  },
  failSection: {
    gap: 10,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  shelfSection: {
    gap: 8,
    padding: 12,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  shelfReasonRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  mismatchContainer: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 16,
    gap: 16,
  },
  comparisonGrid: {
    flexDirection: 'row',
    borderRadius: radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    overflow: 'hidden',
    backgroundColor: colors.surfaceSubtle,
  },
  comparisonCol: {
    flex: 1,
    minWidth: 0,
    padding: 14,
    gap: 4,
  },
  comparisonColRight: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.border,
    backgroundColor: colors.dangerBg,
  },
  comparisonCode: {
    fontFamily: typography.fontMono,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  mismatchActions: {
    gap: 10,
  },
});
