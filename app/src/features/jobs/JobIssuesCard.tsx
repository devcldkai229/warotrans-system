import React, { useRef, useState } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useAuth } from '../auth/authContext';
import { getIssue, getUserErrorMessage, resolveOwnHandoverIssue, transitionIssue } from '../../shared/api';
import { t } from '../../shared/i18n';
import { Scanner } from '../../shared/scan/Scanner';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import type { IssueReportResponse } from '../../shared/types/contracts';
import { BarcodeScanField, Button, Card, StatusPill, Text, TextField } from '../../shared/ui';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { useModalSlot } from '../../shared/ui/useModalSlot';
import { triggerHaptic } from '../../shared/utils/haptics';
import { IssuePhotoSection } from '../safety/IssuePhotoSection';
import { isBlockingHandoverIssue } from './handoverData';
import { formatIssueDescription, humanizeProblemCode } from './jobData';

const CONTAINER_OUTCOME_LABELS: Record<string, string> = {
  RELEASE: 'Release Back to Use',
  ADJUST_QUANTITY: 'Adjust Quantity',
  REPACK: 'Repack & Relabel',
  RELABEL: 'Relabel Container',
  RESTACK: 'Restack Safely',
  FOUND: 'Found',
  SCRAP: 'Scrap Container',
  LOST: 'Mark Lost',
};

interface JobIssuesCardProps {
  issues: IssueReportResponse[];
  containerLabel: (containerId: string) => string;
  canCreateIssue: boolean;
  canManageIssues: boolean;
  onIssueUpdated: () => Promise<unknown>;
}

export function JobIssuesCard({
  issues,
  containerLabel,
  canCreateIssue,
  canManageIssues,
  onIssueUpdated,
}: JobIssuesCardProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const [activeIssueId, setActiveIssueId] = useState<string | null>(null);
  const [detailIssue, setDetailIssue] = useState<IssueReportResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [scannedBarcode, setScannedBarcode] = useState('');
  const [resolution, setResolution] = useState('');
  const [containerOutcome, setContainerOutcome] = useState<string | null>(null);
  const [contentsQuantity, setContentsQuantity] = useState('');
  const [scannerIssueId, setScannerIssueId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorsById, setErrorsById] = useState<Record<string, string | null>>({});
  const detailReqRef = useRef(0);

  const activeIssue = issues.find(item => item.id === activeIssueId) ?? null;
  const resolvedIssue = activeIssue && detailIssue?.id === activeIssue.id ? detailIssue : activeIssue;
  const modalSlot = useModalSlot<'resolve' | 'scanner'>(
    scannerIssueId ? 'scanner' : activeIssue ? 'resolve' : null,
  );
  if (!issues.length) return null;

  const openResolveForm = (issue: IssueReportResponse) => {
    triggerHaptic('tap');
    const reqId = ++detailReqRef.current;
    setActiveIssueId(issue.id);
    setDetailIssue(null);
    setScannedBarcode('');
    setResolution('');
    const presetOutcomes = issue.containerOutcomes ?? [];
    setContainerOutcome(presetOutcomes.length === 1 ? presetOutcomes[0] : null);
    setContentsQuantity('');
    setErrorsById(prev => ({ ...prev, [issue.id]: null }));

    // listIssues omits live containerHold; fetch full issue detail so held-container outcomes & version are authoritative.
    if (canManageIssues && issue.issueType === 'CONTAINER') {
      setDetailLoading(true);
      void getIssue(issue.id)
        .then((full) => {
          if (detailReqRef.current !== reqId) return;
          setDetailIssue(full);
          const outcomes = full.containerOutcomes ?? [];
          if (outcomes.length === 1) {
            setContainerOutcome(outcomes[0]);
          }
          if (typeof full.containerHold?.contentsQuantity === 'number' && full.problemCode !== 'CONTENTS_DAMAGED') {
            setContentsQuantity(String(full.containerHold.contentsQuantity));
          }
        })
        .catch(() => {
          // Keep list snapshot if detail fetch fails; server still validates on submit.
        })
        .finally(() => {
          if (detailReqRef.current === reqId) setDetailLoading(false);
        });
    } else {
      setDetailLoading(false);
    }
  };

  const isHeldByIssue = Boolean(
    resolvedIssue?.containerHold && resolvedIssue.containerHold.holdIssueId === resolvedIssue.id,
  );
  const availableOutcomes = resolvedIssue?.containerOutcomes ?? [];
  const requiresOutcome = Boolean(
    resolvedIssue && canManageIssues && isHeldByIssue && availableOutcomes.length > 0,
  );
  const requiresQuantity = requiresOutcome && containerOutcome === 'ADJUST_QUANTITY';
  const parsedQuantity = contentsQuantity.trim() ? Number(contentsQuantity.trim()) : Number.NaN;
  const heldQty = resolvedIssue?.containerHold?.contentsQuantity ?? null;
  const damagedQtyTooHigh =
    requiresQuantity &&
    resolvedIssue?.problemCode === 'CONTENTS_DAMAGED' &&
    typeof heldQty === 'number' &&
    Number.isFinite(parsedQuantity) &&
    parsedQuantity >= heldQty;
  const quantityValid =
    !requiresQuantity || (Number.isFinite(parsedQuantity) && parsedQuantity > 0 && !damagedQtyTooHigh);
  const isBlockingProblemCode = Boolean(
    resolvedIssue &&
      (resolvedIssue.problemCode === 'WRONG_CONTAINER' || resolvedIssue.problemCode === 'MISSING_CONTAINER'),
  );
  const requiresBarcode = Boolean(
    resolvedIssue &&
      (canManageIssues ? isBlockingProblemCode && !isHeldByIssue : Boolean(resolvedIssue.problemCode)),
  );

  const effectiveResolution =
    resolution.trim() ||
    (requiresOutcome && containerOutcome
      ? (CONTAINER_OUTCOME_LABELS[containerOutcome] ?? containerOutcome)
      : '');

  const handleResolve = async (issue: IssueReportResponse) => {
    if (busyId || detailLoading || !effectiveResolution) return;
    setBusyId(issue.id);
    setErrorsById(prev => ({ ...prev, [issue.id]: null }));
    try {
      if (canManageIssues) {
        await transitionIssue(issue.id, {
          status: 'RESOLVED',
          expectedVersion: issue.version,
          resolution: effectiveResolution,
          scannedBarcode: requiresBarcode ? scannedBarcode.trim() : null,
          containerOutcome: requiresOutcome ? containerOutcome : null,
          contentsQuantity: requiresQuantity ? parsedQuantity : null,
        });
      } else {
        await resolveOwnHandoverIssue(issue.id, {
          expectedVersion: issue.version,
          scannedBarcode: scannedBarcode.trim(),
          resolution: effectiveResolution,
        });
      }
      triggerHaptic('success');
      setActiveIssueId(null);
      setDetailIssue(null);
      setScannedBarcode('');
      setResolution('');
      setContainerOutcome(null);
      setContentsQuantity('');
      await onIssueUpdated();
    } catch (failure) {
      setErrorsById(prev => ({
        ...prev,
        [issue.id]: getUserErrorMessage(failure, 'Could not resolve the issue. Refresh and try again.'),
      }));
      if (canManageIssues && issue.issueType === 'CONTAINER') {
        const reqId = ++detailReqRef.current;
        void getIssue(issue.id)
          .then((fresh) => {
            if (detailReqRef.current === reqId) setDetailIssue(fresh);
          })
          .catch(() => {
            if (detailReqRef.current === reqId) setDetailIssue(null);
          });
      } else {
        setDetailIssue(null);
      }
      void onIssueUpdated();
    } finally {
      setBusyId(null);
    }
  };

  const handleCloseIssue = async (issue: IssueReportResponse) => {
    if (busyId || !canManageIssues) return;
    triggerHaptic('tap');
    setBusyId(issue.id);
    setErrorsById(prev => ({ ...prev, [issue.id]: null }));
    try {
      await transitionIssue(issue.id, {
        status: 'CLOSED',
        expectedVersion: issue.version,
      });
      triggerHaptic('success');
      await onIssueUpdated();
    } catch (failure) {
      setErrorsById(prev => ({
        ...prev,
        [issue.id]: getUserErrorMessage(failure, 'Could not close the issue. Refresh and try again.'),
      }));
      void onIssueUpdated();
    } finally {
      setBusyId(null);
    }
  };

  const confirmCloseIssue = (issue: IssueReportResponse) => {
    if (busyId || !canManageIssues) return;
    const msg = t('Close issue {code}? Closed issues cannot be reopened.', { code: issue.code });
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm(msg)) {
        void handleCloseIssue(issue);
      }
      return;
    }
    Alert.alert(t('Close Issue'), msg, [
      { text: t('Cancel'), style: 'cancel' },
      {
        text: t('Close Issue'),
        style: 'destructive',
        onPress: () => {
          void handleCloseIssue(issue);
        },
      },
    ]);
  };

  return (
    <Card padding="md" gap={0}>
      <Text variant="headline" style={{ marginBottom: 8 }}>
        {t('Reported Issues ({count})', { count: issues.length })}
      </Text>

      {issues.map((issue, index) => {
        const blocking = isBlockingHandoverIssue(issue);
        const canResolve =
          issue.allowedTransitions.includes('RESOLVED') &&
          (canManageIssues || (canCreateIssue && Boolean(issue.problemCode)));
        const canClose = canManageIssues && issue.allowedTransitions.includes('CLOSED');
        const canUploadPhoto =
          canCreateIssue &&
          (session?.role !== 'STAFF' ||
            issue.reportedBy === session?.id ||
            issue.assigneeId === session?.id);
        const busy = busyId === issue.id;
        const issueError = errorsById[issue.id];
        const issueTitle = issue.problemCode ? t(humanizeProblemCode(issue.problemCode)) : issue.code;
        const formattedDescription = formatIssueDescription(issue.description, issue.problemCode, t);
        const metaParts = [
          issue.problemCode ? issue.code : '',
          issue.containerId ? containerLabel(issue.containerId) : '',
        ].filter(Boolean);

        return (
          <View key={issue.id} style={[styles.issueRow, index > 0 && styles.issueRowDivider]}>
            <View style={styles.rowBetween}>
              <Text variant="bodyMedium" fontWeight="700" color="textPrimary" style={{ flex: 1 }}>
                {issueTitle}
              </Text>
              {blocking ? (
                <StatusPill status="WAITING" label="Blocks Handover" tone="danger" size="sm" />
              ) : (
                <StatusPill status={issue.status} size="sm" />
              )}
            </View>

            {metaParts.length > 0 ? (
              <Text variant="caption" color="textSecondary" style={styles.metaLine}>
                {metaParts.join(' · ')}
              </Text>
            ) : null}

            {formattedDescription && formattedDescription !== issueTitle ? (
              <Text variant="body" color="textSecondary">
                {formattedDescription}
              </Text>
            ) : null}

            {issue.resolution ? (
              <Text variant="caption" color="successText">
                {t('Resolution: {text}', { text: t(issue.resolution) })}
              </Text>
            ) : null}

            <IssuePhotoSection
              issue={issue}
              canUpload={canUploadPhoto}
              compact
              onUploaded={onIssueUpdated}
              onRefreshIssue={onIssueUpdated}
            />

            {issueError && activeIssueId !== issue.id ? (
              <Text variant="caption" color="dangerText">
                {issueError}
              </Text>
            ) : null}

            {(canResolve || canClose) ? (
              <View style={styles.actionsRow}>
                {canResolve ? (
                  <Button
                    title={blocking || !canManageIssues ? 'Verify & Resolve' : 'Resolve Issue'}
                    variant="secondary"
                    size="sm"
                    disabled={!!busyId}
                    onPress={() => openResolveForm(issue)}
                    style={styles.flexBtn}
                  />
                ) : null}
                {canClose ? (
                  <Button
                    title="Close Issue"
                    variant="ghost"
                    size="sm"
                    loading={busy}
                    disabled={!!busyId}
                    onPress={() => confirmCloseIssue(issue)}
                    style={styles.flexBtn}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}

      {resolvedIssue ? (
        <BottomSheet
          visible={modalSlot.active === 'resolve'}
          autoHeight
          dismissible={!busyId}
          onClose={() => {
            if (!busyId) {
              detailReqRef.current += 1;
              setActiveIssueId(null);
              setDetailIssue(null);
            }
          }}
          onDismiss={modalSlot.notifyDismissed}
          accessibilityLabel="Verify and resolve issue"
        >
          <ScrollView
            bounces={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.sheetBody}
          >
            <View style={{ gap: 2 }}>
              <Text variant="headline">{requiresBarcode ? 'Verify & Resolve' : 'Resolve Issue'}</Text>
              <Text variant="caption" color="textSecondary">
                {resolvedIssue.code}
                {resolvedIssue.containerId ? ` · ${containerLabel(resolvedIssue.containerId)}` : ''}
              </Text>
            </View>

            {detailLoading ? (
              <View style={styles.detailLoadingRow}>
                <ActivityIndicator size="small" color={colors.textPrimary} />
                <Text variant="caption" color="textSecondary">
                  {t('Checking held container status…')}
                </Text>
              </View>
            ) : null}

            {requiresBarcode ? (
              <BarcodeScanField
                label="Expected Container Barcode"
                value={scannedBarcode}
                onChangeText={setScannedBarcode}
                onSubmit={() => {}}
                onOpenScanner={() => {
                  triggerHaptic('tap');
                  setScannerIssueId(resolvedIssue.id);
                }}
                showVerifyButton={false}
                disabled={busyId === resolvedIssue.id || detailLoading}
              />
            ) : null}

            {requiresOutcome ? (
              <View style={styles.outcomeSection}>
                <Text variant="label" color="textSecondary">
                  {t('Container Outcome')}
                </Text>
                <View style={styles.outcomeGrid}>
                  {availableOutcomes.map((outcome) => {
                    const selected = containerOutcome === outcome;
                    return (
                      <Pressable
                        key={outcome}
                        disabled={busyId === resolvedIssue.id || detailLoading}
                        onPress={() => {
                          triggerHaptic('tap');
                          setContainerOutcome(outcome);
                        }}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        style={({ pressed }) => [
                          styles.outcomeChip,
                          selected && styles.outcomeChipSelected,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text
                          variant="caption"
                          fontWeight={selected ? '700' : '600'}
                          color={selected ? 'primaryText' : 'textPrimary'}
                        >
                          {t(CONTAINER_OUTCOME_LABELS[outcome] ?? outcome)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {requiresQuantity ? (
              <View style={{ gap: 4 }}>
                <TextField
                  value={contentsQuantity}
                  onChangeText={(text) =>
                    setContentsQuantity(text.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1'))
                  }
                  label={t('Remaining Good Quantity')}
                  placeholder={
                    typeof heldQty === 'number'
                      ? t('Current quantity: {qty}', { qty: heldQty })
                      : t('Enter counted quantity')
                  }
                  keyboardType="decimal-pad"
                  editable={busyId !== resolvedIssue.id && !detailLoading}
                />
                {damagedQtyTooHigh && typeof heldQty === 'number' ? (
                  <Text variant="caption" color="dangerText">
                    {t('Enter a quantity less than {qty}.', { qty: heldQty })}
                  </Text>
                ) : null}
              </View>
            ) : null}

            <TextField
              value={resolution}
              onChangeText={setResolution}
              label={requiresOutcome && containerOutcome ? 'Resolution Note (Optional)' : 'Resolution Note'}
              placeholder={
                resolvedIssue.issueType === 'CONTAINER'
                  ? 'Describe how this container issue was corrected'
                  : 'Describe how this issue was resolved'
              }
              multiline
              editable={busyId !== resolvedIssue.id && !detailLoading}
            />

            {!effectiveResolution && (!requiresBarcode || Boolean(scannedBarcode.trim())) && (!requiresOutcome || Boolean(containerOutcome)) ? (
              <Text variant="caption" color="textSecondary">
                {t('Add a short resolution note to confirm.')}
              </Text>
            ) : null}

            {errorsById[resolvedIssue.id] ? (
              <Text variant="caption" color="dangerText">
                {errorsById[resolvedIssue.id]}
              </Text>
            ) : null}

            <Button
              title="Confirm Resolution"
              variant="primary"
              size="lg"
              fullWidth
              loading={busyId === resolvedIssue.id}
              disabled={
                busyId === resolvedIssue.id ||
                detailLoading ||
                !effectiveResolution ||
                (requiresBarcode && !scannedBarcode.trim()) ||
                (requiresOutcome && !containerOutcome) ||
                !quantityValid
              }
              onPress={() => {
                void handleResolve(resolvedIssue);
              }}
            />
            <Button
              title="Cancel"
              variant="ghost"
              size="md"
              fullWidth
              disabled={busyId === resolvedIssue.id}
              onPress={() => {
                detailReqRef.current += 1;
                setActiveIssueId(null);
                setDetailIssue(null);
              }}
            />
          </ScrollView>
        </BottomSheet>
      ) : null}

      <Scanner
        visible={modalSlot.active === 'scanner'}
        onClose={() => setScannerIssueId(null)}
        onDismiss={modalSlot.notifyDismissed}
        expect={['CONTAINER']}
        title="Verify Expected Container"
        manualLabel="Container Barcode"
        onScanResult={(barcode) => {
          setScannedBarcode(barcode.trim());
          setScannerIssueId(null);
        }}
      />
    </Card>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    issueRow: {
      gap: 6,
    },
    issueRowDivider: {
      paddingTop: 12,
      marginTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.rowSeparator,
    },
    rowBetween: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    metaLine: {
      fontFamily: typography.fontMono,
      fontVariant: ['tabular-nums'],
    },
    sheetBody: {
      paddingHorizontal: 20,
      paddingTop: 16,
      paddingBottom: 12,
      gap: 12,
    },
    detailLoadingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    outcomeSection: {
      gap: 8,
    },
    outcomeGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    outcomeChip: {
      minHeight: 44,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      justifyContent: 'center',
    },
    outcomeChipSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.primaryLight,
    },
    pressed: {
      opacity: 0.72,
    },
    actionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      paddingTop: 4,
    },
    flexBtn: {
      flexGrow: 1,
      minWidth: 120,
    },
  });
