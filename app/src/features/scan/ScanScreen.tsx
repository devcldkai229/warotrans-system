import React, { useEffect, useRef, useState } from 'react';
import { Image, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { ArrowUpRight, Box, Camera, CheckCircle2, ClipboardCheck, FileText, Image as ImageIcon, MapPin, Maximize2, Package, PackageCheck, ScanLine, Truck, X, XCircle } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import {
  EASE_OUT,
  LivePulseDot,
  SPRING_POP,
  SPRING_PRESS,
  useReducedMotionPreference,
} from '../../shared/motion';
import { Scanner } from '../../shared/scan/Scanner';
import { resolveScan, type ContainerTask, type ScanTarget } from '../../shared/scan/scanRouter';
import { createScanApi } from '../../shared/scan/scanApi';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { useModalSlot } from '../../shared/ui/useModalSlot';
import { Button, StatusPill, Text, ToggleSwitch } from '../../shared/ui';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import { typography } from '../../shared/theme/typography';
import {
  confirmInspection,
  findOpenInspectionCase,
  uploadInspectionPhoto,
  type ContainerListItem,
  type PickedPhoto,
} from '../../shared/api';
import { getUserErrorMessage } from '../../shared/api/client';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { toast } from '../../shared/context/ToastContext';
import { t } from '../../shared/i18n';
import { triggerHaptic } from '../../shared/utils/haptics';
import { problemsFor } from '../../shared/containerProblems';
import { ProblemCodeChips } from '../../shared/components/ProblemCodeChips';
import { formatContainerLocation } from '../inventory/containerDetailData';
import { pickPhoto } from '../safety/pickPhoto';
import { ContainerLifecycleRail } from '../inventory/ContainerLifecycleRail';

const api = createScanApi();
const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

function TactileInspectionChoice({
  selected,
  selectedStyle,
  baseStyle,
  reducedMotion,
  onPress,
  children,
}: {
  selected: boolean;
  selectedStyle: object;
  baseStyle: object;
  reducedMotion: boolean;
  onPress: () => void;
  children: React.ReactNode;
}) {
  const scale = useSharedValue(1);

  useEffect(() => {
    if (!selected || reducedMotion) return;
    scale.value = withSequence(
      withTiming(1.03, { duration: 100, easing: EASE_OUT }),
      withSpring(1, SPRING_POP),
    );
  }, [selected, reducedMotion, scale]);

  const animStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: scale.value }] }),
    Platform.OS === 'web' ? [scale] : undefined,
  );

  return (
    <AnimatedPressable
      style={[baseStyle, selected && selectedStyle, animStyle]}
      onPress={onPress}
      onPressIn={() => {
        if (!reducedMotion) {
          scale.value = withSpring(0.96, SPRING_PRESS);
        }
      }}
      onPressOut={() => {
        if (!reducedMotion) {
          scale.value = withSpring(1, SPRING_PRESS);
        }
      }}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
    >
      {children}
    </AnimatedPressable>
  );
}

function DefectRevealBlock({
  reducedMotion,
  style,
  children,
}: {
  reducedMotion: boolean;
  style?: object;
  children: React.ReactNode;
}) {
  const opacity = useSharedValue(0);
  const translateY = useSharedValue(reducedMotion ? 0 : 8);

  useEffect(() => {
    opacity.value = withTiming(1, {
      duration: reducedMotion ? 100 : 180,
      easing: EASE_OUT,
    });
    if (!reducedMotion) {
      translateY.value = withTiming(0, { duration: 180, easing: EASE_OUT });
    }
  }, [reducedMotion, opacity, translateY]);

  const animStyle = useAnimatedStyle(
    () => ({
      opacity: opacity.value,
      transform: [{ translateY: translateY.value }],
    }),
    Platform.OS === 'web' ? [opacity, translateY] : undefined,
  );

  return <Animated.View style={[style, animStyle]}>{children}</Animated.View>;
}

/**
 * One scanner for everything: it recognises the code (container, voucher, request, job, shelf, product) and opens what
 * belongs to it. A container opens its card with what can be done with it now.
 */
export function ScanScreen() {
  const { styles } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const canOperate = sessionIs(session, ROLES.adminOrStaff);
  const { goBack, replace } = useNavigation();
  const [resolving, setResolving] = useState(false);
  const [target, setTarget] = useState<Extract<ScanTarget, { type: 'container' }> | null>(null);
  const [inspect, setInspect] = useState<ContainerTask | null>(null);
  const modalSlot = useModalSlot<'scanner' | 'card' | 'inspect'>(
    inspect && target ? 'inspect' : target ? 'card' : 'scanner',
  );

  const onScan = async (_raw: string, scanned: Parameters<typeof resolveScan>[0]) => {
    setResolving(true);
    try {
      const result = await resolveScan(scanned, api);
      if (result.type === 'route') {
        replace(result.screen as never, result.params);
        return;
      }
      if (result.type === 'container') {
        setTarget(result);
        return;
      }
      return { ok: false, message: result.message };
    } finally {
      setResolving(false);
    }
  };

  return <View style={styles.screen}>
    <Scanner
      visible={modalSlot.active === 'scanner'}
      title="Scan QR Code"
      manualLabel="Code"
      placeholder="Enter code or barcode"
      busy={resolving}
      onClose={goBack}
      onDismiss={modalSlot.notifyDismissed}
      onScanResult={(raw, scanned) => onScan(raw, scanned)}
    />
    {target ? <ContainerCard
      visible={modalSlot.active === 'card'}
      container={target.container}
      tasks={canOperate ? target.tasks : []}
      canOperate={canOperate}
      onClose={goBack}
      onDismiss={modalSlot.notifyDismissed}
      onScanAgain={() => setTarget(null)}
      onInspect={setInspect}
      onOpenJob={task => replace('job_detail', { jobId: task.jobId, modal: canOperate ? 'verify' : undefined })}
      onViewDetails={() => {
        triggerHaptic('tap');
        replace('container_detail', { containerId: target.container.id, barcode: target.container.barcode });
      }}
    /> : null}
    {inspect && target ? <InspectionSheet
      visible={modalSlot.active === 'inspect'}
      task={inspect}
      container={target.container}
      onClose={() => setInspect(null)}
      onDismiss={modalSlot.notifyDismissed}
      onDone={() => { setInspect(null); setTarget(null); }}
    /> : null}
  </View>;
}

function ContainerCard({ visible = true, container, tasks, canOperate = true, onClose, onDismiss, onScanAgain, onInspect, onOpenJob, onViewDetails }: {
  visible?: boolean; container: ContainerListItem; tasks: ContainerTask[]; canOperate?: boolean; onClose: () => void; onDismiss?: () => void;
  onScanAgain: () => void; onInspect: (task: ContainerTask) => void; onOpenJob: (task: ContainerTask) => void; onViewDetails: () => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const places = usePlaceDirectory();
  const location = formatContainerLocation(container, places);
  return <BottomSheet visible={visible} onClose={onClose} onDismiss={onDismiss} accessibilityLabel="Scanned container" autoHeight>
    <ScrollView contentContainerStyle={styles.sheet}>
      <View style={styles.head}>
        <View style={styles.headIcon}><Box size={22} color={colors.primaryText} /></View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text variant="title" display="bold" numberOfLines={1} style={styles.headCode}>{container.barcode}</Text>
          <Text variant="caption" color="textSecondary" numberOfLines={1}>{container.productName} · {container.productSku}</Text>
        </View>
        <StatusPill status={container.status} size="sm" />
      </View>

      <ContainerLifecycleRail
        compact
        status={container.status}
        inActiveTransport={container.inActiveTransport}
        hasLocation={location.isOnShelf || Boolean(container.currentEndpointId)}
        voucherType={container.voucher?.type ?? null}
      />

      {container.inActiveTransport ? (
        <View style={styles.transitBadge}>
          <LivePulseDot color={colors.info} size={7} />
          <Truck size={14} color={colors.infoText} />
          <Text variant="caption" fontWeight="600" color="infoText">
            In Active Transport
          </Text>
        </View>
      ) : null}

      <View style={styles.infoGroup}>
        <View style={styles.infoRow}>
          <MapPin size={15} color={colors.textMuted} />
          <Text variant="caption" color="textMuted" style={styles.infoLabel}>Location</Text>
          <Text variant="bodyMedium" fontWeight="600" numberOfLines={1} style={styles.infoValue}>{location.primary}</Text>
        </View>
        {container.contentsQuantity != null ? (
          <>
            <View style={styles.infoDivider} />
            <View style={styles.infoRow}>
              <Package size={15} color={colors.textMuted} />
              <Text variant="caption" color="textMuted" style={styles.infoLabel}>Quantity</Text>
              <Text variant="bodyMedium" mono fontWeight="600" numberOfLines={1} style={styles.infoValue}>
                {t('Qty {quantity}', { quantity: container.contentsQuantity })}
              </Text>
            </View>
          </>
        ) : null}
        {container.voucher ? (
          <>
            <View style={styles.infoDivider} />
            <View style={styles.infoRow}>
              <FileText size={15} color={colors.textMuted} />
              <Text variant="caption" color="textMuted" style={styles.infoLabel}>Voucher</Text>
              <Text variant="bodyMedium" mono fontWeight="600" numberOfLines={1} style={styles.infoValue}>{container.voucher.code}</Text>
            </View>
          </>
        ) : null}
      </View>

      {tasks.map(task => task.operation === 'INSPECTION_CONFIRM'
        ? <Button key={task.stepId} title={t('Inspect ({job})', { job: task.jobNo })} icon={ClipboardCheck} fullWidth onPress={() => onInspect(task)} />
        : <Button key={task.stepId} title={task.operation === 'PICKUP_CONFIRM' ? t('Confirm loading ({job})', { job: task.jobNo }) : t('Confirm unloading ({job})', { job: task.jobNo })}
            icon={task.operation === 'PICKUP_CONFIRM' ? Truck : PackageCheck} fullWidth onPress={() => onOpenJob(task)} />)}
      {!tasks.length ? (
        <Text variant="caption" color="textSecondary">
          {canOperate ? 'No job is waiting for this container right now.' : 'View details to inspect this container.'}
        </Text>
      ) : null}
      <Button title="View Details" icon={Maximize2} variant="secondary" fullWidth onPress={onViewDetails} />
      <Button title="Scan Another Code" icon={ScanLine} variant="ghost" fullWidth onPress={onScanAgain} />
    </ScrollView>
  </BottomSheet>;
}

/** As many as the server takes for one stage of a case. */
const MAX_FAILED_PHOTOS = 3;

/** Quality inspection: the result goes to the job's INSPECTION_CONFIRM step; a failure needs a reason and a photo. */
export function InspectionSheet({ visible = true, task, container, onClose, onDismiss, onDone }: { visible?: boolean; task: Pick<ContainerTask, 'stepId' | 'jobNo'>; container: Pick<ContainerListItem, 'id' | 'barcode'>; onClose: () => void; onDismiss?: () => void; onDone: () => void }) {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const [result, setResult] = useState<'PASSED' | 'FAILED' | null>(null);
  const [note, setNote] = useState('');
  const [defects, setDefects] = useState<string[]>([]);
  const [removed, setRemoved] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [photos, setPhotos] = useState<PickedPhoto[]>([]);
  // No camera or no permission must not keep the robot waiting: the photo is then added to the case later.
  const [photoUnavailable, setPhotoUnavailable] = useState(false);
  const needsCustomNote = defects.includes('OTHER');
  const photoOk = photos.length > 0 || photoUnavailable;
  const inspectionProblems = problemsFor('INSPECTION');

  const submit = async () => {
    if (!result || pending) return;
    if (result === 'FAILED' && !defects.length) {
      setError(t('Choose what is wrong with the container.'));
      return;
    }
    if (result === 'FAILED' && needsCustomNote && !note.trim()) {
      setError(t('Say what is wrong with the container.'));
      return;
    }
    if (result === 'FAILED' && !removed) {
      setError(t('Take the container off the robot first, then confirm it is off.'));
      return;
    }
    if (result === 'FAILED' && !photoOk) {
      setError(t('Add a photo of the problem.'));
      return;
    }
    setPending(true);
    setError(null);
    try {
      const scanned = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(container.barcode) ? null : container.barcode;
      const effectiveNote = result === 'FAILED'
        ? (needsCustomNote
          ? note.trim()
          : defects
            .map((code) => inspectionProblems.find((problem) => problem.code === code)?.label ?? code)
            .join(', '))
        : null;
      await confirmInspection(
        task.stepId,
        result,
        effectiveNote,
        scanned,
        container.id,
        result === 'FAILED' ? defects : [],
        result === 'FAILED' ? removed : false,
      );
      triggerHaptic('success');
      toast.success(result === 'PASSED' ? t('{code} passed inspection.', { code: container.barcode }) : t('{code} failed inspection.', { code: container.barcode }));
      if (result === 'FAILED') await sendPhotos();
      onDone();
    } catch (failure) {
      setError(getUserErrorMessage(failure, 'The inspection could not be saved.'));
    } finally {
      setPending(false);
    }
  };

  /** The result is saved already: photos that do not get through are added later on the case. */
  const sendPhotos = async () => {
    let sent = 0;
    try {
      const issueId = photos.length ? (await findOpenInspectionCase(container.id))?.issueId : null;
      if (issueId) {
        for (const photo of photos) {
          try {
            await uploadInspectionPhoto(issueId, photo, 'BEFORE');
            sent += 1;
          } catch {
            // One failed photo does not stop the others; the warning below tells what is missing.
          }
        }
      }
    } catch {
      // Told below.
    }
    if (sent === 0 || sent < photos.length) {
      toast.warning(t('The photo is still missing.'), t('Add it under Held at the inspection before the report.'));
    }
  };

  // A double tap on Android must not open a second picker over the first one.
  const pickingRef = useRef(false);
  const [picking, setPicking] = useState(false);
  const addPhoto = async (source: 'camera' | 'library') => {
    if (pickingRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    setError(null);
    try {
      const photo = await pickPhoto(source);
      if (photo) setPhotos(current => [...current, photo].slice(0, MAX_FAILED_PHOTOS));
    } catch (failure) {
      setPhotoUnavailable(true);
      setError(getUserErrorMessage(failure, 'The photo could not be taken.'));
    } finally {
      pickingRef.current = false;
      setPicking(false);
    }
  };

  const canSubmit = Boolean(result)
    && !picking
    && !pending
    && (result === 'PASSED' || (defects.length > 0 && removed && photoOk && (!needsCustomNote || Boolean(note.trim()))));

  return (
    <BottomSheet visible={visible} onClose={onClose} dismissible={!pending} onDismiss={onDismiss} accessibilityLabel="Inspection" autoHeight>
      <View style={styles.inspectHeader}>
        <View style={styles.inspectHeaderMeta}>
          <Text variant="title" numberOfLines={1}>
            Inspection
          </Text>
          <Text variant="code" color="textSecondary" numberOfLines={1} style={styles.inspectCode}>
            {container.barcode} · {task.jobNo}
          </Text>
        </View>
        <Pressable
          onPress={() => {
            triggerHaptic('tap');
            onClose();
          }}
          disabled={pending}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={t('Close')}
          style={({ pressed }) => [styles.inspectCloseBtn, pressed && styles.inspectCloseBtnPressed]}
        >
          <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
        </Pressable>
      </View>
      <View style={styles.inspectHeaderDivider} />
      <ScrollView style={styles.inspectScroll} contentContainerStyle={styles.inspectBody} keyboardShouldPersistTaps="handled">
        <View style={styles.choiceRow}>
          <TactileInspectionChoice
            selected={result === 'PASSED'}
            baseStyle={styles.choice}
            selectedStyle={styles.choicePass}
            reducedMotion={reducedMotion}
            onPress={() => {
              triggerHaptic('tap');
              setResult('PASSED');
              setError(null);
            }}
          >
            <CheckCircle2 size={24} color={result === 'PASSED' ? colors.successText : colors.success} />
            <Text variant="bodyMedium" fontWeight="700" color={result === 'PASSED' ? 'successText' : 'textPrimary'}>
              Passed
            </Text>
          </TactileInspectionChoice>
          <TactileInspectionChoice
            selected={result === 'FAILED'}
            baseStyle={styles.choice}
            selectedStyle={styles.choiceFail}
            reducedMotion={reducedMotion}
            onPress={() => {
              triggerHaptic('tap');
              setResult('FAILED');
              setError(null);
            }}
          >
            <XCircle size={24} color={result === 'FAILED' ? colors.dangerText : colors.danger} />
            <Text variant="bodyMedium" fontWeight="700" color={result === 'FAILED' ? 'dangerText' : 'textPrimary'}>
              Failed
            </Text>
          </TactileInspectionChoice>
        </View>

        {result === 'FAILED' ? (
          <DefectRevealBlock reducedMotion={reducedMotion} style={styles.defectSection}>
            <Text variant="label" color="textSecondary">Select issues</Text>
            <ProblemCodeChips
              problems={inspectionProblems}
              selected={defects}
              onChange={(next) => {
                setDefects(next);
                if (error) setError(null);
              }}
              multiple
              tone="danger"
              disabled={pending}
            />
            <Text variant="label" color="textSecondary">Photos of the problem</Text>
            {photos.length ? (
              <View style={styles.photoRow}>
                {photos.map(photo => (
                  <Pressable
                    key={photo.photoId}
                    disabled={pending}
                    onPress={() => setPhotos(current => current.filter(item => item.photoId !== photo.photoId))}
                    accessibilityRole="button"
                    accessibilityLabel={t('Remove this photo')}
                  >
                    <Image source={{ uri: photo.uri }} style={styles.photo} />
                    <View style={styles.photoRemove}><X size={12} color="#ffffff" /></View>
                  </Pressable>
                ))}
              </View>
            ) : null}
            {photos.length < MAX_FAILED_PHOTOS ? (
              <View style={styles.photoRow}>
                <Button title="Take Photo" icon={Camera} variant="secondary" size="sm" style={styles.photoButton} disabled={pending || picking} onPress={() => { void addPhoto('camera'); }} />
                <Button title="Choose Photo" icon={ImageIcon} variant="secondary" size="sm" style={styles.photoButton} disabled={pending || picking} onPress={() => { void addPhoto('library'); }} />
              </View>
            ) : null}
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                setRemoved((prev) => !prev);
                if (error) setError(null);
              }}
              disabled={pending}
              accessibilityRole="switch"
              accessibilityState={{ checked: removed, disabled: pending }}
              accessibilityLabel={t('I took this container off the robot')}
              style={({ pressed }) => [
                styles.removedRow,
                removed && styles.removedRowChecked,
                pressed && { opacity: 0.85 },
              ]}
            >
              <Text variant="bodyMedium" fontWeight="600" style={{ flex: 1 }}>
                I took this container off the robot
              </Text>
              <ToggleSwitch
                value={removed}
                onValueChange={(val) => {
                  triggerHaptic('tap');
                  setRemoved(val);
                  if (error) setError(null);
                }}
                accessibilityLabel={t('I took this container off the robot')}
                disabled={pending}
              />
            </Pressable>
            {needsCustomNote ? (
              <DefectRevealBlock reducedMotion={reducedMotion}>
                <TextInput
                  style={styles.note}
                  value={note}
                  onChangeText={(text) => {
                    setNote(text);
                    if (error) setError(null);
                  }}
                  multiline
                  placeholder={t('Describe the issue…')}
                  placeholderTextColor={colors.textMuted}
                  accessibilityLabel="Inspection note"
                />
              </DefectRevealBlock>
            ) : null}
          </DefectRevealBlock>
        ) : null}
      </ScrollView>
      <View style={styles.inspectFooter}>
        {error ? <Text variant="caption" color="dangerText" accessibilityRole="alert">{error}</Text> : null}
        <Button title="Save Inspection" size="lg" fullWidth loading={pending} disabled={!canSubmit} onPress={() => { void submit(); }} />
      </View>
    </BottomSheet>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#0b0d12' },
  resolving: { position: 'absolute', alignSelf: 'center', top: '45%', flexDirection: 'row', gap: 10, padding: 14, borderRadius: 14, backgroundColor: 'rgba(15,23,42,0.85)', zIndex: 20 },
  sheet: { paddingHorizontal: 20, paddingBottom: 16, gap: 14 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  headIcon: {
    width: 44,
    height: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.primaryBorder,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primaryLight,
  },
  headCode: { fontSize: 18, lineHeight: 23, letterSpacing: -0.35, fontVariant: ['tabular-nums'] },
  transitBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.infoBg,
    borderWidth: 1,
    borderColor: colors.infoBorder,
  },
  infoGroup: {
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 13,
    paddingVertical: 11,
  },
  infoDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
    marginLeft: 36,
  },
  infoLabel: {
    fontSize: 11,
    fontWeight: '600',
    flexShrink: 0,
  },
  infoValue: {
    flex: 1,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  inspectHeader: {
    paddingHorizontal: 20,
    paddingTop: 2,
    paddingBottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  inspectHeaderMeta: { flex: 1, minWidth: 0, gap: 2 },
  inspectHeaderDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  inspectCloseBtn: {
    width: 32,
    height: 32,
    borderRadius: radii.full,
    backgroundColor: colors.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inspectCloseBtnPressed: { opacity: 0.72, transform: [{ scale: 0.94 }] },
  inspectBody: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 16, gap: 14 },
  inspectCode: { fontVariant: ['tabular-nums'] },
  choiceRow: { flexDirection: 'row', gap: 10 },
  choice: { flex: 1, alignItems: 'center', gap: 6, paddingVertical: 14, borderRadius: radii.lg, borderWidth: 1.5, borderColor: colors.border, backgroundColor: colors.surface },
  choicePass: { backgroundColor: colors.successBg, borderColor: colors.success },
  choiceFail: { backgroundColor: colors.dangerBg, borderColor: colors.danger },
  defectSection: { gap: 10 },
  inspectScroll: { flexGrow: 0, flexShrink: 1 },
  inspectFooter: { gap: 8, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 2, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  photoRow: { flexDirection: 'row', gap: 8 },
  photoButton: { flex: 1 },
  photo: { width: 72, height: 72, borderRadius: radii.md, backgroundColor: colors.surfaceMuted },
  photoRemove: {
    position: 'absolute', top: 4, right: 4, width: 20, height: 20, borderRadius: 10,
    alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)',
  },
  removedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSubtle,
  },
  removedRowChecked: {
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface,
  },
  note: { minHeight: 80, padding: 12, borderRadius: radii.md, borderWidth: 1, borderColor: colors.border, color: colors.textPrimary, textAlignVertical: 'top', backgroundColor: colors.surfaceSubtle, ...typography.sansRegular },
});
