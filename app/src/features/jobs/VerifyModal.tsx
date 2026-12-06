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
import { toast } from '../../shared/context/ToastContext';
import { triggerHaptic } from '../../shared/utils/haptics';
import { ApiError, confirmHandover, failJobContainer, getContainerByBarcode } from '../../shared/api';
import type { JobDetailResponse, JobStatus, JobStepResponse } from '../../shared/types/contracts';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { handoverStatus } from './handoverData';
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
  onSuccess: (code: string, updatedJob?: JobDetailResponse | null) => void;
  onReportIssue: () => void;
  onRefreshJob: () => Promise<JobDetailResponse>;
}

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
  onSuccess,
  onReportIssue,
  onRefreshJob,
}: VerifyModalProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [barcodeInput, setBarcodeInput] = useState(initialBarcodeInput);
  const [mismatch, setMismatch] = useState(initialMismatch);
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [failReason, setFailReason] = useState<string | null>(null);
  const [failCode, setFailCode] = useState<string[]>([]);
  const submissionVersion = useRef(0);
  const submissionPending = useRef(false);
  const status = handoverStatus(step, jobStatus);
  const handoverProblems = problemsFor('HANDOVER');
  const needsCustomFailNote = failCode.includes('OTHER');

  useEffect(() => {
    submissionVersion.current++;
    submissionPending.current = false;
    if (visible) {
      setVerificationError(null);
      setBarcodeInput(initialBarcodeInput);
      setMismatch(initialMismatch);
      setIsSubmitting(false);
      setFailReason(null);
      setFailCode([]);
    }
    return () => { submissionVersion.current++; };
  }, [visible, jobStepId, initialMismatch, initialBarcodeInput]);

  useEffect(() => {
    if (!status.canConfirm) {
      submissionVersion.current++; submissionPending.current = false;
      setIsSubmitting(false); setIsScannerOpen(false); setMismatch(false);
    }
  }, [status.canConfirm]);

  const handleVerify = async (codeToVerify?: string) => {
    const code = (codeToVerify ?? barcodeInput).trim();
    if (!code || isSubmitting || submissionPending.current || !status.canConfirm) return;
    setVerificationError(null);

    if (code.toUpperCase() === targetContainer.toUpperCase() || code.toUpperCase() === targetContainerId?.toUpperCase()) {
      const attempt = ++submissionVersion.current;
      submissionPending.current = true;
      setIsSubmitting(true);
      try {
        if (!jobStepId || !targetContainerId) throw new Error('No waiting handover step is available. Refresh the job.');
        const targetIsUuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(targetContainerId || '');
        const resolved = targetIsUuid ? null : await getContainerByBarcode(code);
        if (attempt !== submissionVersion.current) return;
        const resolvedContainerId = targetIsUuid ? targetContainerId! : resolved?.id || targetContainerId || code;
        // containerId carries only the UUID; what was scanned goes as scannedBarcode and the server compares it too.
        const res = await confirmHandover({
          jobStepId,
          scannedContainerBarcode: code,
          containerId: resolvedContainerId,
          note: `Handover confirmed for ${code} on ${robotCode}`,
        });
        if (attempt !== submissionVersion.current) return;
        triggerHaptic('success');
        setMismatch(false);
        toast.success(`Payload ${code} verified. Handover completed.`);
        onSuccess(code, res && 'status' in res && res.id ? res as JobDetailResponse : null);
      } catch (err: any) {
        if (attempt !== submissionVersion.current) return;
        setVerificationError(err?.message || 'Handover confirmation failed');
        if (err instanceof ApiError && ['job_not_running', 'job_step_not_waiting'].includes(err.code || '')) {
          try { await onRefreshJob(); } catch { /* Keep the original confirmation error visible. */ }
        }
      } finally {
        if (attempt === submissionVersion.current) { submissionPending.current = false; setIsSubmitting(false); }
      }
    } else {
      triggerHaptic('error');
      setMismatch(true);
      toast.error(`Barcode mismatch: scanned ${code}, expected ${targetContainer}.`);
    }
  };

  const handleScannerResult = (scanned: string) => {
    triggerHaptic('tap');
    setIsScannerOpen(false);
    setBarcodeInput(scanned);
    handleVerify(scanned);
  };

  if (!visible) return null;

  if (isScannerOpen) {
    return (
      <BarcodeScannerHUD
        visible={isScannerOpen}
        targetBarcode={targetContainer}
        expect={['CONTAINER']}
        onClose={() => setIsScannerOpen(false)}
        onScanResult={handleScannerResult}
      />
    );
  }

  const effectiveFailReason = needsCustomFailNote
    ? (failReason ?? '').trim()
    : (handoverProblems.find((problem) => problem.code === failCode[0])?.label ?? failCode[0] ?? '');
  const canFailSubmit = Boolean(failCode.length) && (!needsCustomFailNote || Boolean(effectiveFailReason)) && !isSubmitting;

  return (
    <BottomSheet
      onClose={isSubmitting ? () => {} : onClose}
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

          {/* Primary Action */}
          {status.canConfirm ? (
            <Button
              title={isSubmitting ? 'Confirming...' : 'Confirm Handover'}
              variant="primary"
              onPress={() => handleVerify()}
              disabled={!barcodeInput.trim() || isSubmitting}
              loading={isSubmitting}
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
                onPress={onReportIssue}
                style={styles.secondaryBtn}
              />
              {jobStepId && targetContainerId ? (
                <Button
                  title="Mark Failed"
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
                onChange={setFailCode}
                tone="danger"
                disabled={isSubmitting}
              />
              {needsCustomFailNote ? (
                <TextField
                  label="Reason"
                  placeholder="Describe the issue…"
                  value={failReason}
                  onChangeText={setFailReason}
                  editable={!isSubmitting}
                />
              ) : null}
              <Button
                title={isSubmitting ? 'Reporting...' : 'Mark Failed'}
                variant="danger"
                disabled={!canFailSubmit}
                loading={isSubmitting}
                onPress={() => {
                  setIsSubmitting(true);
                  failJobContainer(jobStepId, targetContainerId, effectiveFailReason, failCode[0])
                    .then((res) => {
                      toast.success('Container reported failed. The job goes on without it.');
                      setFailReason(null);
                      setFailCode([]);
                      onSuccess(targetContainer ?? '', res && 'status' in res && res.id ? (res as unknown as JobDetailResponse) : null);
                    })
                    .catch((err: Error) => setVerificationError(err?.message || 'The report failed'))
                    .finally(() => setIsSubmitting(false));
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
              onPress={onReportIssue}
              icon={AlertTriangle}
              size="md"
              fullWidth
            />
          </View>
        </View>
      )}
    </BottomSheet>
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
