import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Camera, Check, Image as ImageIcon } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '../../app/navigation/NavigationContext';
import {
  approveInspectionCase,
  getInspectionCase,
  getIssue,
  getUserErrorMessage,
  handCarryInspectionCase,
  listInspectionCases,
  listStorageLocations,
  redeliverInspectionCases,
  rejectInspectionCase,
  reportInspectionCase,
  uploadInspectionPhoto,
  type InspectionCase,
  type InspectionReportBody,
  type IssuePhotoStage,
  type PickedPhoto,
} from '../../shared/api';
import { toast } from '../../shared/context/ToastContext';
import { t } from '../../shared/i18n';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { Scanner } from '../../shared/scan/Scanner';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { BarcodeScanField, Button, EmptyState, ScreenHeader, SegmentedControl, StatusPill, Text, TextField } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { AuthorizedEvidencePhoto } from '../safety/AuthorizedEvidencePhoto';
import { isIssuePhotoPath } from '../safety/issuePhotoData';
import { pickPhoto } from '../safety/pickPhoto';
import { transportDate } from '../transport/transportRequestData';
import {
  CASE_STATUS,
  caseOutcome,
  dispositionOptions,
  dispositionText,
  isItsBarcode,
  needsApproval,
  parseQuantity,
  placeName,
  problemLabel,
  reportBlock,
  sameTrip,
} from './inspectionData';
import { displayCode } from '../../shared/displayCode';

const MAX_PHOTOS_PER_STAGE = 3;

/** One package held at the inspection: photos, the report, then by hand to a shelf or by a robot. */
export function InspectionCaseScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { goBack, navigate, params } = useNavigation();
  const insets = useSafeAreaInsets();
  const places = usePlaceDirectory();
  const client = useQueryClient();
  const caseId = String(params?.caseId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      if (timer) clearTimeout(timer);
      // Scroll after KeyboardAvoidingView shrinks the viewport so bottom form inputs stay visible.
      timer = setTimeout(() => {
        timer = null;
        scrollRef.current?.scrollToEnd({ animated: true });
      }, 60);
    });
    return () => {
      if (timer) clearTimeout(timer);
      sub.remove();
    };
  }, []);
  const found = useQuery({
    queryKey: ['inspection-case', caseId],
    queryFn: ({ signal }) => getInspectionCase(caseId, signal),
    enabled: Boolean(caseId),
    refetchInterval: query => (query.state.data && !query.state.data.issueId ? 2_000 : 15_000),
  });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['inspection-case', caseId] }),
      client.invalidateQueries({ queryKey: ['inspection-cases'] }),
      client.invalidateQueries({ queryKey: ['inspection-issue'] }),
    ]);
  };
  const handlePullRefresh = async () => {
    if (isPullRefreshing) return;
    setIsPullRefreshing(true);
    try {
      await refresh();
    } finally {
      setIsPullRefreshing(false);
    }
  };
  const act = useMutation({
    mutationFn: ({ run }: { run: () => Promise<unknown>; done: string }) => run(),
    onSuccess: (_result, { done }) => {
      setError(null);
      triggerHaptic('success');
      toast.success(t(done));
    },
    onError: failure => setError(getUserErrorMessage(failure, 'It could not be saved.')),
    onSettled: refresh,
  });

  const row = found.data;
  if (!row) {
    return (
      <View style={styles.screen}>
        <ScreenHeader title="Held at the inspection" canGoBack onBack={goBack} />
        {found.isError || !caseId ? (
          <EmptyState
            title="This package is not available to you."
            message={found.error ? getUserErrorMessage(found.error, 'Check the connection and try again.') : undefined}
            actionTitle="Retry"
            onAction={() => { void found.refetch(); }}
          />
        ) : <ActivityIndicator style={styles.loading} color={colors.textSecondary} />}
      </View>
    );
  }

  const status = CASE_STATUS[row.status];
  const target = placeName(places, row.originalStorageLocationCode ?? row.originalEndpointCode);
  const run = (action: () => Promise<unknown>, done: string) => act.mutate({ run: action, done });

  return (
    <View style={styles.screen}>
      <ScreenHeader title="Held at the inspection" subtitle={row.requestCode} canGoBack onBack={goBack} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'web' ? undefined : 'padding'}
      >
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 16) + 24 }]}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={isPullRefreshing}
            onRefresh={() => { void handlePullRefresh(); }}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        <View style={styles.card}>
          <View style={styles.between}>
            <Text variant="title" display="bold" numberOfLines={1} style={styles.flex} selectable>
              {displayCode(row.barcode)}
            </Text>
            <StatusPill status={row.status} label={t(status.label)} tone={status.tone} size="sm" />
          </View>
          <Fact label="Problem" value={row.defects.map(problemLabel).join(', ')} note={row.failureNote} />
          <Fact label="Where" value={placeName(places, row.endpointCode)} />
          <Fact label="Failed" value={[transportDate(row.failedAt), row.failedByName].filter(Boolean).join(' · ')} />
          <Fact label="Was going to" value={target} />
          {row.disposition ? (
            <Fact
              label="Inspection report"
              value={`${t(dispositionText(row.disposition, row.defects).label)}${row.goodQuantity != null ? ` (${row.goodQuantity})` : ''}`}
              note={[row.reportNote, row.reportedByName].filter(Boolean).join(' · ')}
            />
          ) : null}
          {row.destinationCode && (row.status === 'MOVING' || row.status === 'CLOSED') ? (
            <Fact label="Destination" value={placeName(places, row.destinationCode)} />
          ) : null}
          {row.outcome ? <Fact label="Result" value={t(caseOutcome(row.outcome))} /> : null}
          {row.redeliveryJobId ? (
            <Button
              title={t('Open the new trip {job}', { job: row.redeliveryJobNo ?? '' })}
              variant="secondary"
              size="sm"
              onPress={() => navigate('job_detail', { jobId: row.redeliveryJobId })}
            />
          ) : null}
        </View>

        {row.shelfOnly && row.status !== 'CLOSED' ? (
          <Notice>The request was cancelled: it may only go back to a shelf.</Notice>
        ) : null}
        {row.status === 'AWAITING_REPORT' && row.rejectionReason ? (
          <Notice>{t('The report was sent back: {reason}', { reason: row.rejectionReason })}</Notice>
        ) : null}
        {row.status === 'AWAITING_APPROVAL' && !row.actions.includes('APPROVE') ? (
          <Notice>An Administrator checks the report: these goods leave the stock.</Notice>
        ) : null}

        <CasePhotos row={row} onChanged={refresh} />

        {row.actions.includes('REPORT') ? (
          <ReportForm
            row={row}
            busy={act.isPending}
            onSend={body => run(() => reportInspectionCase(row.id, body), 'The report was sent.')}
          />
        ) : null}

        {row.actions.includes('APPROVE') ? (
          <View style={styles.card}>
            <Text variant="bodyMedium">These goods leave the stock when you approve.</Text>
            <Button
              title="Approve"
              fullWidth
              disabled={act.isPending}
              onPress={() => run(() => approveInspectionCase(row.id), 'The report was approved.')}
            />
            <TextField
              label="Reason (required to send it back)"
              value={reason}
              onChangeText={setReason}
              maxLength={500}
            />
            <Button
              title="Send it back"
              variant="secondary"
              fullWidth
              disabled={act.isPending || !reason.trim()}
              onPress={() => run(async () => {
                await rejectInspectionCase(row.id, reason.trim());
                setReason('');
              }, 'The report was sent back.')}
            />
          </View>
        ) : null}

        {row.actions.includes('HAND_CARRY') || row.actions.includes('REDELIVER') ? (
          <WayOn row={row} target={target} busy={act.isPending} onAct={run} />
        ) : null}

        {error ? <Text variant="caption" color="dangerText" accessibilityRole="alert">{error}</Text> : null}
      </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

function Fact({ label, value, note }: { label: string; value: string; note?: string | null }) {
  const { styles } = useThemedStyles(createStyles);
  return (
    <View style={styles.fact}>
      <Text variant="caption" color="textSecondary" style={styles.factLabel}>{label}</Text>
      <View style={styles.flex}>
        <Text variant="bodyMedium">{value}</Text>
        {note ? <Text variant="caption" color="textSecondary">{note}</Text> : null}
      </View>
    </View>
  );
}

function Notice({ children }: { children: string }) {
  const { styles } = useThemedStyles(createStyles);
  return (
    <View style={styles.notice}>
      <Text variant="caption" color="warningText" accessibilityRole="alert">{children}</Text>
    </View>
  );
}

function Choice({ selected, label, hint, multiple, onPress }: {
  selected: boolean; label: string; hint?: string; multiple?: boolean; onPress: () => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  return (
    <Pressable
      onPress={() => { triggerHaptic('tap'); onPress(); }}
      accessibilityRole={multiple ? 'checkbox' : 'radio'}
      accessibilityState={{ checked: selected }}
      style={({ pressed }) => [styles.choice, selected && styles.choiceOn, pressed && styles.pressed]}
    >
      <View style={styles.flex}>
        <Text variant="bodyMedium" fontWeight="600">{label}</Text>
        {hint ? <Text variant="caption" color="textSecondary">{hint}</Text> : null}
      </View>
      {selected ? <Check size={18} color={colors.primaryText} /> : null}
    </Pressable>
  );
}

function CasePhotos({ row, onChanged }: { row: InspectionCase; onChanged: () => Promise<void> }) {
  const { styles } = useThemedStyles(createStyles);
  const issue = useQuery({
    queryKey: ['inspection-issue', row.issueId],
    queryFn: ({ signal }) => getIssue(row.issueId!, signal),
    enabled: Boolean(row.issueId),
  });
  const [busy, setBusy] = useState<{ stage: IssuePhotoStage; source: 'camera' | 'library' | 'retry' } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A photo that could not be sent is kept, so it need not be taken again.
  const [unsent, setUnsent] = useState<{ photo: PickedPhoto; stage: IssuePhotoStage } | null>(null);

  if (!row.issueId) {
    return <Text variant="caption" color="textSecondary">Its issue is being made; photos can be added in a moment.</Text>;
  }
  const issueId = row.issueId;

  const add = async (stage: IssuePhotoStage, from: 'camera' | 'library' | PickedPhoto) => {
    if (busy) return;
    const source = typeof from === 'string' ? from : 'retry';
    setBusy({ stage, source });
    setError(null);
    let photo: PickedPhoto | null = null;
    try {
      photo = typeof from === 'string' ? await pickPhoto(from) : from;
      if (!photo) return;
      await uploadInspectionPhoto(issueId, photo, stage);
      setUnsent(null);
      triggerHaptic('success');
      await onChanged();
    } catch (failure) {
      if (photo) setUnsent({ photo, stage });
      setError(getUserErrorMessage(failure, 'The photo could not be sent.'));
    } finally {
      setBusy(null);
    }
  };

  const photos = (issue.data?.evidence ?? []).filter(item => item.kind === 'PHOTO' && isIssuePhotoPath(item.uri));
  const section = (stage: IssuePhotoStage, title: string) => {
    const shown = photos.filter(item => (item.stage ?? 'BEFORE') === stage);
    const canAdd = row.actions.includes('REPORT') && shown.length < MAX_PHOTOS_PER_STAGE;
    return (
      <View style={styles.photos}>
        <Text variant="bodyMedium" fontWeight="600">{title}</Text>
        {shown.map((item, index) => (
          <AuthorizedEvidencePhoto key={item.uri} uri={item.uri!} index={index + 1} total={shown.length} />
        ))}
        {!shown.length ? <Text variant="caption" color="textSecondary">No photo yet.</Text> : null}
        {canAdd && unsent?.stage === stage ? (
          <Button
            title="Send the photo again"
            size="sm"
            loading={busy?.stage === stage && busy.source === 'retry'}
            disabled={busy !== null}
            onPress={() => { void add(stage, unsent.photo); }}
          />
        ) : null}
        {canAdd ? (
          <View style={styles.row}>
            <Button
              title="Take Photo"
              icon={Camera}
              variant="secondary"
              size="sm"
              style={styles.flex}
              loading={busy?.stage === stage && busy.source === 'camera'}
              disabled={busy !== null}
              onPress={() => { void add(stage, 'camera'); }}
            />
            <Button
              title="Choose Photo"
              icon={ImageIcon}
              variant="secondary"
              size="sm"
              style={styles.flex}
              loading={busy?.stage === stage && busy.source === 'library'}
              disabled={busy !== null}
              onPress={() => { void add(stage, 'library'); }}
            />
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.card}>
      {section('BEFORE', 'Photos of the problem')}
      {section('AFTER', 'Photos after it was dealt with')}
      {error ? <Text variant="caption" color="dangerText" accessibilityRole="alert">{error}</Text> : null}
    </View>
  );
}

/** The barcode of this package, scanned or typed; another one is told so at once. */
function ItsBarcode({ row, value, onChange }: { row: InspectionCase; value: string; onChange: (value: string) => void }) {
  const [scanning, setScanning] = useState(false);
  const wrong = value.trim().length >= (row.barcode?.length ?? 1) && !isItsBarcode(row, value);
  return (
    <>
      <BarcodeScanField
        label="Barcode of the package"
        value={value}
        onChangeText={onChange}
        onSubmit={() => undefined}
        showVerifyButton={false}
        onOpenScanner={() => setScanning(true)}
        error={wrong ? t('That is not the barcode of this package.') : null}
      />
      <Scanner
        visible={scanning}
        title="Scan the package"
        expect={['CONTAINER']}
        onClose={() => setScanning(false)}
        onScanResult={(_raw, scanned) => {
          if (!isItsBarcode(row, scanned.code)) return { ok: false, message: t('That is not the barcode of this package.') };
          onChange(scanned.code);
          setScanning(false);
          return undefined;
        }}
      />
    </>
  );
}

function ReportForm({ row, busy, onSend }: { row: InspectionCase; busy: boolean; onSend: (body: InspectionReportBody) => void }) {
  const { styles } = useThemedStyles(createStyles);
  const [disposition, setDisposition] = useState('');
  const [quantity, setQuantity] = useState('');
  const [note, setNote] = useState('');
  const [scanned, setScanned] = useState('');
  const blocked = reportBlock(row, { disposition, note, scanned, quantity });

  return (
    <View style={styles.card}>
      <Text variant="bodyMedium" fontWeight="700">What was done with the goods</Text>
      <View style={styles.choices} accessibilityRole="radiogroup">
        {dispositionOptions(row).map(option => (
          <Choice
            key={option.value}
            selected={disposition === option.value}
            label={option.label}
            hint={disposition === option.value ? option.hint : undefined}
            onPress={() => setDisposition(option.value)}
          />
        ))}
      </View>
      {disposition === 'ADJUST_QUANTITY' ? (
        <TextField label="Counted quantity" value={quantity} onChangeText={setQuantity} keyboardType="decimal-pad" />
      ) : null}
      {disposition !== 'LOST' ? <ItsBarcode row={row} value={scanned} onChange={setScanned} /> : null}
      <TextField label="What you found and did" value={note} onChangeText={setNote} maxLength={1000} />
      {blocked ? <Text variant="caption" color="textSecondary">{blocked}</Text> : null}
      {needsApproval(disposition) ? (
        <Text variant="caption" color="warningText">The goods leave the stock: an Administrator must agree first.</Text>
      ) : null}
      <Button
        title="Send the report"
        size="lg"
        fullWidth
        loading={busy}
        disabled={busy || blocked !== null}
        onPress={() => onSend({
          disposition,
          note: note.trim(),
          goodQuantity: disposition === 'ADJUST_QUANTITY' ? parseQuantity(quantity) : undefined,
          scannedBarcode: scanned.trim() || undefined,
        })}
      />
    </View>
  );
}

/** The goods may leave: a robot fetches them in a new trip of the same request, or a person carries them to a shelf. */
function WayOn({ row, target, busy, onAct }: {
  row: InspectionCase; target: string; busy: boolean; onAct: (action: () => Promise<unknown>, done: string) => void;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [way, setWay] = useState<'ROBOT' | 'HAND'>('ROBOT');
  const [toShelf, setToShelf] = useState(false);
  const [shelfId, setShelfId] = useState('');
  const [scanned, setScanned] = useState('');
  const [also, setAlso] = useState<string[]>([]);
  const needsShelf = way === 'HAND' || toShelf || row.shelfOnly;
  const shelves = useQuery({
    queryKey: ['inspection-shelves', row.warehouseId],
    queryFn: ({ signal }) => listStorageLocations({ warehouseId: row.warehouseId, activeOnly: true }, signal),
    enabled: needsShelf,
  });
  const siblings = useQuery({
    queryKey: ['inspection-cases', 'request', row.transportRequestId],
    queryFn: ({ signal }) => listInspectionCases({ status: 'CLEARED', transportRequestId: row.transportRequestId }, signal),
  });
  const together = sameTrip(row, siblings.data?.items ?? []);
  const ready = (!needsShelf || Boolean(shelfId)) && (way === 'ROBOT' || isItsBarcode(row, scanned));

  const submit = () => {
    if (way === 'HAND') {
      onAct(
        () => handCarryInspectionCase(row.id, { storageLocationId: shelfId, levelNo: 1, scannedBarcode: scanned.trim() }),
        'The package is on its shelf.',
      );
      return;
    }
    const caseIds = [row.id, ...together.filter(other => also.includes(other.id)).map(other => other.id)];
    onAct(
      () => redeliverInspectionCases(needsShelf
        ? { caseIds, destination: 'SHELF', storageLocationId: shelfId, levelNo: 1 }
        : { caseIds, destination: 'ORIGINAL' }),
      'A robot was asked to fetch it.',
    );
  };

  return (
    <View style={styles.card}>
      <Text variant="bodyMedium" fontWeight="700">Take it away from the inspection</Text>
      <SegmentedControl
        value={way}
        onChange={value => { triggerHaptic('tap'); setWay(value); }}
        accessibilityLabel="Take it away from the inspection"
        options={[{ label: 'A robot comes here', value: 'ROBOT' }, { label: 'Carried by hand', value: 'HAND' }]}
      />
      {way === 'ROBOT' && !row.shelfOnly ? (
        <View style={styles.choices} accessibilityRole="radiogroup">
          <Choice selected={!toShelf} label={t('As the request wanted: {place}', { place: target })} onPress={() => setToShelf(false)} />
          <Choice selected={toShelf} label={row.originalIsShelf ? 'Another shelf' : 'Back to a shelf, not shipped'} onPress={() => setToShelf(true)} />
        </View>
      ) : null}
      {needsShelf ? (
        <View style={styles.choices} accessibilityRole="radiogroup">
          <Text variant="caption" color="textSecondary">Choose a shelf</Text>
          {shelves.isPending ? <ActivityIndicator color={colors.textSecondary} /> : null}
          {shelves.isError ? <Text variant="caption" color="dangerText">Could not load active shelves.</Text> : null}
          {(shelves.data?.items ?? []).map(shelf => (
            <Choice key={shelf.id} selected={shelfId === shelf.id} label={shelf.name} hint={shelf.code} onPress={() => setShelfId(shelf.id)} />
          ))}
        </View>
      ) : null}
      {way === 'HAND' ? <ItsBarcode row={row} value={scanned} onChange={setScanned} /> : null}
      {way === 'ROBOT' && together.length ? (
        <View style={styles.choices}>
          <Text variant="caption" color="textSecondary">On the same trip</Text>
          {together.map(other => (
            <Choice
              key={other.id}
              multiple
              selected={also.includes(other.id)}
              label={displayCode(other.barcode)}
              onPress={() => setAlso(also.includes(other.id) ? also.filter(id => id !== other.id) : [...also, other.id])}
            />
          ))}
        </View>
      ) : null}
      <Button
        title={way === 'HAND' ? 'It is on that shelf' : 'Ask for a robot'}
        size="lg"
        fullWidth
        loading={busy}
        disabled={busy || !ready}
        onPress={submit}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    loading: { marginTop: 40 },
    content: { padding: 16, gap: 14 },
    card: {
      padding: 14,
      gap: 12,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    flex: { flex: 1, minWidth: 0 },
    row: { flexDirection: 'row', gap: 8 },
    between: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    fact: { flexDirection: 'row', gap: 10 },
    factLabel: { width: 96 },
    notice: {
      padding: 12,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.warningBorder,
      backgroundColor: colors.warningBg,
    },
    photos: { gap: 8 },
    choices: { gap: 8 },
    choice: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 48,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
    },
    choiceOn: { borderColor: colors.primaryBorder, backgroundColor: colors.primaryLight },
    pressed: { opacity: 0.78 },
  });
