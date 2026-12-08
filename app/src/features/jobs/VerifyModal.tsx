import React, { useEffect, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AlertTriangle,
  Check,
  PackageCheck,
  RefreshCw,
  Timer,
  X,
} from 'lucide-react-native';
import { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { BarcodeScanField, Button, Text, TextField } from '../../shared/ui';
import { toast } from '../../shared/context/ToastContext';
import { triggerHaptic } from '../../shared/utils/haptics';
import { ApiError, confirmHandover, failJobContainer, getContainerByBarcode } from '../../shared/api';
import type { PutawayReason } from '../../shared/api/executionApi';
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
  onSuccess,
  onReportIssue,
  onRefreshJob,
}: VerifyModalProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [barcodeInput, setBarcodeInput] = useState(initialBarcodeInput);
  const [mismatch, setMismatch] = useState(initialMismatch);
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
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

  useEffect(() => {
    submissionVersion.current++;
    submissionPending.current = false;
    if (visible) {
      setVerificationError(null);
      setBarcodeInput(initialBarcodeInput);
      setMismatch(initialMismatch);
      setIsSubmitting(false);
      setShelfOpen(false); setShelfCode(''); setShelfLevel(''); setShelfReason(null);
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

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={styles.modalOverlay}>
        <Pressable style={styles.backdrop} onPress={onClose} />

        <View style={styles.sheetContainer}>
          {!mismatch ? (
            /* Normal Verification Flow */
            <ScrollView
              style={styles.sheetScroll}
              contentContainerStyle={[styles.sheetContent, { paddingBottom: Math.max(insets.bottom, 24) }]}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/* Header */}
              <View style={styles.headerRow}>
                <View style={styles.headerTitleCol}>
                  <View style={styles.eyebrowRow}>
                    <Text variant="caption" color={colors.primary} style={styles.eyebrow}>
                      {isBulkMode ? 'Batch Dock Handover' : 'Handover Verification'}
                    </Text>
                    <View style={styles.timerBadge}>
                      <Timer size={13} color={colors.warning} />
                      <Text
                        variant="caption"
                        color={colors.warning}
                        style={styles.timerText}
                      >
                        {status.completed ? 'Completed' : 'Waiting'}
                      </Text>
                    </View>
                  </View>

                  <Text variant="title" style={styles.sheetTitle}>
                    {isBulkMode ? `Confirm Batch · ${robotCode}` : `Confirm Handover · ${robotCode}`}
                  </Text>
                  <Text variant="caption" color={colors.textSecondary}>
                    {location}
                  </Text>
                </View>

                <Pressable
                  onPress={onClose}
                  style={styles.closeBtn}
                  accessibilityLabel="Close verification"
                >
                  <X size={20} color={colors.textSecondary} />
                </Pressable>
              </View>

              <View style={[styles.handoverStatus, status.completed && styles.handoverCompleted]} accessibilityLiveRegion="polite">
                <Text variant="bodyMedium" color={status.completed ? colors.successText : colors.textPrimary}>{status.message}</Text>
                {status.canConfirm ? <Text variant="body">After loading or unloading this container, scan its barcode here or press the confirmation button on the robot.</Text> : null}
              </View>

              {/* Target Container Card */}
              <View style={styles.targetCard}>
                <View style={styles.targetCardHeader}>
                  <View style={styles.targetBadge}>
                    <PackageCheck size={14} color="#ffffff" style={{ marginRight: 4 }} />
                    <Text variant="caption" style={styles.targetBadgeText}>
                      Target Tote
                    </Text>
                  </View>
                  <Text variant="caption" color={colors.textSecondary} style={styles.shelfText}>
                    {targetShelf}
                  </Text>
                </View>

                <View style={styles.targetCodeRow}>
                  <Text variant="title" style={styles.targetCode}>
                    {targetContainer}
                  </Text>
                  {productName ? (
                    <Text variant="bodyMedium" color={colors.textSecondary}>
                      {quantity ? <Text style={styles.boldQty}>{quantity} × </Text> : null}{productName}
                    </Text>
                  ) : (
                    <Text variant="caption" color={colors.textSecondary}>
                      Container Barcode
                    </Text>
                  )}
                </View>
              </View>

              {/* Barcode Scan & Input Console */}
              {status.canConfirm && (
                <BarcodeScanField
                  label="Scan or Enter Barcode"
                  value={barcodeInput}
                  onChangeText={(val) => {
                    setBarcodeInput(val);
                    if (mismatch) setMismatch(false);
                    if (verificationError) setVerificationError(null);
                  }}
                  onSubmit={() => handleVerify()}
                  onOpenScanner={() => setIsScannerOpen(true)}
                  placeholder={`e.g. ${targetContainer}`}
                  showVerifyButton={false}
                  error={verificationError}
                  disabled={isSubmitting}
                />
              )}

              {status.canConfirm && isDropoff ? (
                !shelfOpen ? (
                  <Button title="Shelf full or scan the shelf" variant="outline" onPress={() => setShelfOpen(true)} size="md" fullWidth />
                ) : (
                  <View style={{ gap: 8 }}>
                    <Text variant="bodyMedium" fontWeight="700">Shelf where you put the container</Text>
                    <Text variant="caption" color={colors.textSecondary}>
                      Scan the shelf label. Another shelf than the planned one is refused unless you say why the planned place could not take it.
                    </Text>
                    <BarcodeScanField
                      label="Shelf label"
                      value={shelfCode}
                      onChangeText={(val) => { setShelfCode(val); if (verificationError) setVerificationError(null); }}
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
                    />
                    <Text variant="caption" color={colors.textSecondary}>Why not the planned place?</Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                      {(['SHELF_FULL', 'LEVEL_FULL', 'SHELF_BLOCKED'] as PutawayReason[]).map(reason => (
                        <Button
                          key={reason}
                          title={PUTAWAY_REASON_LABEL[reason]}
                          variant={shelfReason === reason ? 'primary' : 'outline'}
                          size="sm"
                          onPress={() => setShelfReason(shelfReason === reason ? null : reason)}
                        />
                      ))}
                    </View>
                    <Button title="Do not scan the shelf" variant="ghost" size="sm"
                      onPress={() => { setShelfOpen(false); setShelfCode(''); setShelfLevel(''); setShelfReason(null); }} />
                  </View>
                )
              ) : null}

              {!status.canConfirm && verificationError && !status.completed ? <Text variant="body" color={colors.danger}>{verificationError}</Text> : null}

              {/* Bottom Actions */}
              {status.canConfirm ? <View style={styles.actionRow}>
                <Button
                  title="Report Issue"
                  variant="outline"
                  onPress={onReportIssue}
                  icon={AlertTriangle}
                  size="lg"
                  style={styles.issueButton}
                />
                <Button
                  title={isSubmitting ? 'Confirming...' : 'Confirm Handover'}
                  variant="primary"
                  onPress={() => handleVerify()}
                  disabled={!barcodeInput.trim() || isSubmitting}
                  icon={Check}
                  size="lg"
                  style={styles.confirmButton}
                />
              </View> : <Button title="Close" onPress={onClose} size="lg" fullWidth />}

              {status.canConfirm && jobStepId && targetContainerId ? (
                failReason === null ? (
                  <Button title="Container cannot go on" variant="outline" onPress={() => setFailReason('')} size="lg" fullWidth />
                ) : (
                  <View style={{ gap: 8 }}>
                    <Text variant="bodyMedium" fontWeight="700">What is wrong?</Text>
                    <ProblemCodeChips problems={problemsFor('HANDOVER')} selected={failCode} onChange={setFailCode} disabled={isSubmitting} />
                    <TextField
                      placeholder="Why can this container not go on?"
                      value={failReason}
                      onChangeText={setFailReason}
                    />
                    <Button
                      title={isSubmitting ? 'Reporting...' : 'Report container failed'}
                      variant="danger"
                      disabled={!failReason.trim() || !failCode.length || isSubmitting}
                      onPress={() => {
                        setIsSubmitting(true);
                        failJobContainer(jobStepId, targetContainerId, failReason.trim(), failCode[0])
                          .then(res => {
                            toast.success('Container reported failed. The job goes on without it.');
                            setFailReason(null);
                            setFailCode([]);
                            onSuccess(targetContainer ?? '', res && 'status' in res && res.id ? res as unknown as JobDetailResponse : null);
                          })
                          .catch((err: Error) => setVerificationError(err?.message || 'The report failed'))
                          .finally(() => setIsSubmitting(false));
                      }}
                      size="lg"
                      fullWidth
                    />
                  </View>
                )
              ) : null}
            </ScrollView>
          ) : (
            /* Barcode Mismatch Alert Screen */
            <View style={[styles.mismatchContainer, { paddingBottom: Math.max(insets.bottom, 24) }]}>
              <View style={styles.mismatchHeader}>
                <View style={styles.mismatchIconWell}>
                  <AlertTriangle size={24} color={colors.danger} />
                </View>
                <View style={styles.mismatchHeaderText}>
                  <Text variant="title" color={colors.danger}>
                    Barcode Mismatch Detected
                  </Text>
                  <Text variant="caption" color={colors.textSecondary} style={{ marginTop: 2 }}>
                    Scanned tote does not match expected payload for this stop.
                  </Text>
                </View>
              </View>

              {/* Comparison Box */}
              <View style={styles.comparisonGrid}>
                <View style={styles.comparisonCol}>
                  <Text variant="caption" color={colors.textMuted} style={styles.comparisonLabel}>
                    Expected Container
                  </Text>
                  <Text variant="title" style={styles.comparisonExpected}>
                    {targetContainer}
                  </Text>
                  <Text variant="caption" color={colors.textSecondary} numberOfLines={1}>
                    {targetShelf}
                  </Text>
                </View>

                <View style={[styles.comparisonCol, styles.comparisonColRight]}>
                  <Text variant="caption" color={colors.danger} style={styles.comparisonLabel}>
                    Scanned Barcode
                  </Text>
                  <Text variant="title" color={colors.danger} style={styles.comparisonScanned}>
                    {barcodeInput || '—'}
                  </Text>
                  <Text variant="caption" color={colors.danger} numberOfLines={1}>
                    Incorrect / Misplaced Tote
                  </Text>
                </View>
              </View>

              {/* Actions */}
              <View style={styles.mismatchActions}>
                <Button
                  title="Retry Barcode Scan"
                  variant="primary"
                  onPress={() => {
                    setMismatch(false);
                    setBarcodeInput('');
                  }}
                  icon={RefreshCw}
                  size="lg"
                  fullWidth
                />
                <Button
                  title="Report Misplaced Container"
                  variant="danger"
                  onPress={onReportIssue}
                  icon={AlertTriangle}
                  size="md"
                  fullWidth
                />
              </View>
            </View>
          )}
        </View>

        {/* Embedded Barcode Scanner HUD */}
        <BarcodeScannerHUD
          visible={isScannerOpen}
          targetBarcode={targetContainer}
          expect={['CONTAINER']}
          onClose={() => setIsScannerOpen(false)}
          onScanResult={handleScannerResult}
        />
        <BarcodeScannerHUD
          visible={isShelfScannerOpen}
          targetBarcode={targetShelf}
          expect={['LOCATION']}
          onClose={() => setIsShelfScannerOpen(false)}
          onScanResult={(scanned) => { triggerHaptic('tap'); setIsShelfScannerOpen(false); setShelfCode(scanned); }}
        />
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.65)',
    justifyContent: 'flex-end',
  },
  handoverStatus: { backgroundColor: colors.surfaceSubtle, borderRadius: radii.md, padding: 12, gap: 6 },
  handoverCompleted: { backgroundColor: colors.successBg },
  backdrop: {
    ...StyleSheet.absoluteFill,
  },
  sheetContainer: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    maxHeight: '88%',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.14,
    shadowRadius: 16,
    elevation: 16,
  },
  sheetScroll: {
    flexGrow: 0,
  },
  sheetContent: {
    padding: 20,
    gap: 16,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
  },
  headerTitleCol: {
    flex: 1,
    gap: 4,
  },
  eyebrowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  eyebrow: {
    fontWeight: '700',
    letterSpacing: 0.6,
  },
  timerBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: colors.warningBg,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radii.pill,
  },
  timerText: {
    fontWeight: '700',
    fontSize: 12,
  },
  sheetTitle: {
    fontWeight: '700',
    marginTop: 2,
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
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    gap: 12,
  },
  targetCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  targetBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.darkAction,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radii.pill,
  },
  targetBadgeText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 12,
  },
  shelfText: {
    fontWeight: '600',
  },
  targetCodeRow: {
    gap: 2,
  },
  targetCode: {
    fontWeight: '800',
    fontSize: 22,
    letterSpacing: 0.5,
    fontFamily: typography.fontMono,
  },
  boldQty: {
    fontWeight: '700',
    color: colors.textPrimary,
  },
  actionRow: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 8,
  },
  issueButton: {
    flex: 1,
  },
  confirmButton: {
    flex: 2,
  },
  mismatchContainer: {
    padding: 20,
    gap: 20,
  },
  mismatchHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  mismatchIconWell: {
    width: 48,
    height: 48,
    borderRadius: radii.md,
    backgroundColor: colors.dangerBg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mismatchHeaderText: {
    flex: 1,
  },
  comparisonGrid: {
    flexDirection: 'row',
    borderRadius: radii.lg,
    borderWidth: 1,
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
    borderLeftWidth: 1,
    borderLeftColor: colors.border,
    backgroundColor: colors.dangerBg,
  },
  comparisonLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  comparisonExpected: {
    fontWeight: '700',
    fontSize: 18,
  },
  comparisonScanned: {
    fontWeight: '700',
    fontSize: 18,
  },
  mismatchActions: {
    gap: 10,
  },
});
