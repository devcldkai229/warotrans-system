import { mobileCapabilities } from '../../shared/api/capabilities';
import React, { useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { t } from '../../shared/i18n';
import {
  Camera,
  Check,
  PauseCircle,
} from 'lucide-react-native';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, Card, StatusPill, Text, TextField, ToggleSwitch } from '../../shared/ui';
import { useAndroidKeyboardInset } from '../../shared/ui/BottomSheet';
import { triggerHaptic } from '../../shared/utils/haptics';
import type { IssueStatus } from '../../shared/types/contracts';
import type { IssueAndPauseOutcome, IssueReceipt } from '../jobs/jobData';
import { IssuePhotoSection } from '../safety/IssuePhotoSection';

export type IncidentCategory =
  | 'WRONG_CONTAINER'
  | 'MISSING_CONTAINER'
  | 'CONTAINER_DAMAGED'
  | 'BARCODE_UNREADABLE'
  | 'UNSAFE_LOAD'
  | 'SHELF_BLOCKED'
  | 'AMR_PATH_BLOCKED'
  | 'ROBOT_FAULT';

export interface IssueSubmitInput {
  category: IncidentCategory;
  notes: string;
  pauseJob: boolean;
  containerId?: string;
  existingIssue?: IssueReceipt | null;
}

interface IssueReportingModalProps {
  visible: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  onSubmit: (input: IssueSubmitInput) => Promise<IssueAndPauseOutcome>;
  onRefreshJob?: () => Promise<unknown>;
  robotCode?: string;
  jobId?: string;
  containerCode?: string;
  containers?: { containerId: string; code: string }[];
  initialCategory?: IncidentCategory;
  initialContainerId?: string;
  canPause?: boolean;
}

const CONTAINER_CATEGORIES = new Set<IncidentCategory>([
  'WRONG_CONTAINER',
  'MISSING_CONTAINER',
  'CONTAINER_DAMAGED',
  'BARCODE_UNREADABLE',
  'UNSAFE_LOAD',
]);

const CATEGORIES: {
  id: IncidentCategory;
  title: string;
  blocksHandover?: boolean;
}[] = [
  { id: 'WRONG_CONTAINER', title: 'Wrong container', blocksHandover: true },
  { id: 'MISSING_CONTAINER', title: 'Missing container', blocksHandover: true },
  { id: 'CONTAINER_DAMAGED', title: 'Container damaged' },
  { id: 'BARCODE_UNREADABLE', title: 'Barcode unreadable' },
  { id: 'SHELF_BLOCKED', title: 'Shelf blocked' },
  { id: 'UNSAFE_LOAD', title: 'Unsafe load' },
  { id: 'ROBOT_FAULT', title: 'Robot fault' },
  { id: 'AMR_PATH_BLOCKED', title: 'Path blocked' },
];

export function IssueReportingModal({
  visible,
  onClose,
  onDismiss,
  onSubmit,
  onRefreshJob,
  robotCode = 'Unassigned',
  jobId = '',
  containerCode,
  containers = [],
  initialCategory,
  initialContainerId,
  canPause = false,
}: IssueReportingModalProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const androidKeyboardInset = useAndroidKeyboardInset(visible);
  const availableCategories = containers.length > 0 || (initialCategory && CONTAINER_CATEGORIES.has(initialCategory))
    ? CATEGORIES
    : CATEGORIES.filter((c) => !CONTAINER_CATEGORIES.has(c.id));
  const defaultCategory: IncidentCategory = initialCategory
    ?? (containers.length > 0 ? 'CONTAINER_DAMAGED' : 'ROBOT_FAULT');
  const [selectedCat, setSelectedCat] = useState<IncidentCategory>(defaultCategory);
  const [selectedContainerId, setSelectedContainerId] = useState<string | undefined>(
    initialContainerId ?? containers[0]?.containerId,
  );
  const [notes, setNotes] = useState('');
  const [pauseJob, setPauseJob] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState<'report' | 'pause' | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdIssue, setCreatedIssue] = useState<IssueReceipt | null>(null);
  const [pauseUncertain, setPauseUncertain] = useState(false);

  const wasVisibleRef = useRef(false);
  useEffect(() => {
    const justOpened = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!justOpened) return;
    setSelectedCat(defaultCategory);
    setSelectedContainerId(initialContainerId ?? containers[0]?.containerId);
    setNotes('');
    setPauseJob(false);
    setIsSubmitting(null);
    setSubmitError(null);
    setCreatedIssue(null);
    setPauseUncertain(false);
  }, [visible, defaultCategory, initialContainerId, containers]);

  const handleAction = async (shouldPause: boolean) => {
    if (isSubmitting) return;
    triggerHaptic('warning');
    setIsSubmitting(shouldPause ? 'pause' : 'report');
    setSubmitError(null);
    try {
      const isContainerCategory = CONTAINER_CATEGORIES.has(selectedCat);
      const outcome = await onSubmit({
        category: selectedCat,
        notes,
        pauseJob: shouldPause,
        containerId: isContainerCategory ? selectedContainerId : undefined,
        existingIssue: createdIssue,
      });
      if (outcome.pauseError) {
        setCreatedIssue(outcome.issue);
        setPauseUncertain(outcome.pauseUncertain);
        setSubmitError(
          outcome.pauseError instanceof Error
            ? outcome.pauseError.message
            : t('Job could not be paused. Refresh the job before trying again.'),
        );
        return;
      }
      onClose();
    } catch (error: unknown) {
      setSubmitError(error instanceof Error && error.message.trim() ? error.message : t('Incident could not be recorded.'));
    } finally {
      setIsSubmitting(null);
    }
  };

  const [iosKeepMounted, setIosKeepMounted] = useState(visible);

  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    if (visible) setIosKeepMounted(true);
  }, [visible]);

  if (!visible) {
    if (Platform.OS === 'ios' && iosKeepMounted) {
      return (
        <Modal
          visible={false}
          animationType="slide"
          transparent={false}
          statusBarTranslucent
          navigationBarTranslucent
          onRequestClose={isSubmitting ? () => {} : onClose}
          onDismiss={() => {
            setIosKeepMounted(false);
            onDismiss?.();
          }}
        >
          <View />
        </Modal>
      );
    }
    return null;
  }

  const formLocked = Boolean(createdIssue) || Boolean(isSubmitting);
  const displayRobot = t(robotCode);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent={false}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={isSubmitting ? () => {} : onClose}
      onDismiss={() => {
        setIosKeepMounted(false);
        onDismiss?.();
      }}
    >
      <View style={styles.fullScreenContainer}>
        <SubScreenHeader
          label={containerCode ? `${displayRobot} · ${containerCode}` : displayRobot}
          title="Report Issue"
          onBack={isSubmitting ? () => {} : onClose}
        />

        <KeyboardAvoidingView
          style={[
            styles.keyboardBody,
            Platform.OS === 'android' && androidKeyboardInset > 0
              ? { paddingBottom: androidKeyboardInset }
              : undefined,
          ]}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
        <ScrollView style={styles.scrollArea} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          {createdIssue && (
            <View style={styles.partialBox}>
              <Text variant="bodyMedium" fontWeight="700" color="warningText">
                {t('Issue {code} recorded', { code: createdIssue.code })}
              </Text>
              <Text variant="caption" color="warningText">
                {pauseUncertain
                  ? t('The pause result could not be confirmed. Refresh the job to verify whether it paused before retrying.')
                  : t('The ticket is saved. Retry pausing only, without creating another ticket.')}
              </Text>
            </View>
          )}

          {/* 1. Category List */}
          <View style={styles.section}>
            <Text variant="label" color="textSecondary">Incident category</Text>
            <View style={styles.catGroup}>
              {availableCategories.map((c, index) => {
                const isSelected = selectedCat === c.id;
                return (
                  <Pressable
                    key={c.id}
                    disabled={formLocked}
                    onPress={() => {
                      triggerHaptic('tap');
                      setSelectedCat(c.id);
                    }}
                    style={({ pressed }) => [
                      styles.catRow,
                      index > 0 && styles.catRowBorder,
                      isSelected && styles.catRowSelected,
                      pressed && !formLocked && { opacity: 0.72 },
                      formLocked && styles.locked,
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected, disabled: formLocked }}
                  >
                    <View style={styles.catTitleRow}>
                      <Text
                        variant="bodyMedium"
                        fontWeight={isSelected ? '600' : '500'}
                        color={isSelected ? 'primaryText' : 'textPrimary'}
                        style={{ flexShrink: 1 }}
                      >
                        {c.title}
                      </Text>
                      {c.blocksHandover ? (
                        <StatusPill status="WAITING" label="Blocks Handover" tone="warning" size="sm" />
                      ) : null}
                    </View>
                    {isSelected ? (
                      <Check size={17} color={colors.primary} strokeWidth={2.4} style={{ flexShrink: 0 }} />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>

          {CONTAINER_CATEGORIES.has(selectedCat) && containers.length === 1 && (
            <View style={styles.singleContainerRow}>
              <Text variant="caption" color="textSecondary">Affected Container</Text>
              <Text variant="code" fontWeight="600" color="textPrimary">
                {containers[0].code}
              </Text>
            </View>
          )}

          {CONTAINER_CATEGORIES.has(selectedCat) && containers.length > 1 && (
            <View style={styles.section}>
              <Text variant="label" color="textSecondary">Affected Container</Text>
              <View style={styles.containerChipRow}>
                {containers.map((item) => {
                  const chosen = selectedContainerId === item.containerId;
                  return (
                    <Pressable
                      key={item.containerId}
                      disabled={formLocked}
                      onPress={() => {
                        triggerHaptic('tap');
                        setSelectedContainerId(item.containerId);
                      }}
                      style={[styles.containerChip, chosen && styles.containerChipSelected, formLocked && styles.locked]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: chosen, disabled: formLocked }}
                    >
                      <Text
                        variant="code"
                        fontWeight="600"
                        color={chosen ? 'primaryText' : 'textPrimary'}
                      >
                        {item.code}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}

          {/* 2. Details, Pause Toggle & Photo Evidence */}
          <Card padding="md" gap={12}>
            <TextField
              label="Details (Optional)"
              accessibilityLabel="Operator description"
              value={notes}
              onChangeText={setNotes}
              editable={!formLocked}
              maxLength={500}
              placeholder="Add context if needed…"
              multiline
              numberOfLines={3}
            />

            {canPause && !createdIssue ? (
              <View style={styles.pauseRow}>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text variant="bodyMedium" fontWeight="600" color="textPrimary">
                    Pause job on submit
                  </Text>
                  <Text variant="caption" color="textSecondary">
                    Requests the robot to stop — verify stop before approaching
                  </Text>
                </View>
                <ToggleSwitch
                  value={pauseJob}
                  onValueChange={(next) => {
                    triggerHaptic('tap');
                    setPauseJob(next);
                  }}
                  disabled={formLocked}
                  accessibilityLabel={t('Pause job on submit')}
                />
              </View>
            ) : null}

            {createdIssue && typeof createdIssue.version === 'number' ? (
              <IssuePhotoSection
                issue={{
                  id: createdIssue.id,
                  version: createdIssue.version,
                  status: createdIssue.status as IssueStatus,
                  evidence: createdIssue.evidence ?? [],
                }}
                canUpload
                onUploaded={(updated) => {
                  setCreatedIssue(updated);
                  void onRefreshJob?.();
                }}
                onRefreshIssue={onRefreshJob}
              />
            ) : (
              <View style={styles.photoHintRow}>
                <Camera size={15} color={colors.textMuted} style={{ flexShrink: 0 }} />
                <Text variant="caption" color="textSecondary" style={{ flex: 1 }}>
                  Photos can be attached after submitting.
                </Text>
              </View>
            )}
          </Card>
        </ScrollView>

        {!mobileCapabilities.reportIssue && (
          <View style={styles.errorBanner}>
            <Text variant="label" color="dangerText">
              Reporting is unavailable on this backend. Contact the supervisor directly.
            </Text>
          </View>
        )}
        {submitError ? (
          <View style={styles.errorBanner}>
            <Text variant="label" color="dangerText" accessibilityRole="alert">
              {submitError}
            </Text>
          </View>
        ) : null}
        <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 16) }]}>
          {createdIssue ? (
            <View style={styles.footerStack}>
              {canPause && (
                <Button
                  title="Retry Pause Only"
                  icon={PauseCircle}
                  onPress={() => { void handleAction(true); }}
                  disabled={Boolean(isSubmitting)}
                  loading={isSubmitting === 'pause'}
                  variant="danger"
                  size="lg"
                  fullWidth
                />
              )}
              <Button
                title="Refresh & Close"
                onPress={() => {
                  void onRefreshJob?.();
                  onClose();
                }}
                disabled={Boolean(isSubmitting)}
                variant="secondary"
                size="md"
                fullWidth
              />
            </View>
          ) : (
            <Button
              title={pauseJob ? 'Submit & Pause Job' : 'Submit Issue'}
              onPress={() => { void handleAction(pauseJob); }}
              disabled={Boolean(isSubmitting) || !mobileCapabilities.reportIssue}
              loading={Boolean(isSubmitting)}
              variant={pauseJob ? 'danger' : 'primary'}
              size="lg"
              fullWidth
            />
          )}
        </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  fullScreenContainer: {
    flex: 1,
    backgroundColor: colors.background,
  },
  keyboardBody: {
    flex: 1,
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 32,
    gap: 14,
  },
  locked: {
    opacity: 0.6,
  },
  partialBox: {
    backgroundColor: colors.warningBg,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    padding: 14,
    gap: 4,
  },
  section: {
    gap: 8,
  },
  catGroup: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  catRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 48,
  },
  catRowBorder: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.rowSeparator,
  },
  catRowSelected: {
    backgroundColor: colors.primaryLight,
  },
  catTitleRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  singleContainerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  containerChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  containerChip: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    justifyContent: 'center',
  },
  containerChipSelected: {
    borderColor: colors.primaryBorder,
    backgroundColor: colors.primaryLight,
  },
  pauseRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  photoHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingTop: 4,
  },
  errorBanner: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: colors.dangerBg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.dangerBorder,
  },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  footerStack: {
    gap: 10,
  },
});
