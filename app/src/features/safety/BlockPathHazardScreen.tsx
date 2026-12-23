import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  Droplets,
  Info,
  Layers,
  MapPin,
  PackageX,
  RefreshCw,
  Route,
  Search,
  ShieldAlert,
  Truck,
  Wrench,
} from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import {
  getIssue,
  getMapVersionDetail,
  getUserErrorMessage,
  listIssues,
  reportWarehouseHazard,
  transitionIssue,
} from '../../shared/api';
import { getOperatingContext } from '../../shared/api/operatingContextApi';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { getLanguage, t } from '../../shared/i18n';
import type { ThemeColors } from '../../shared/theme/colors';
import { dockReservedSpace } from '../../shared/theme/layout';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import type {
  HazardType,
  IssueReportResponse,
  IssueSeverity,
  IssueStatus,
} from '../../shared/types/contracts';
import {
  Button,
  EmptyState,
  SegmentedControl,
  StatusPill,
  Text,
  TextField,
  KeyboardAvoidingBody,
} from '../../shared/ui';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  buildHazardRequestBody,
  collectMapHazardLocations,
  createHazardRequestId,
  formatHazardLocationTitle,
  formatHazardMeta,
  HAZARD_SEVERITY_OPTIONS,
  HAZARD_TYPE_OPTIONS,
  hazardPayloadFingerprint,
  hazardSeverityTone,
  hazardTypeLabel,
  type HazardLocationKind,
  type HazardLocationOption,
} from './hazardReportData';
import { IssuePhotoSection } from './IssuePhotoSection';

const LOCATION_KIND_OPTIONS: ReadonlyArray<{ label: string; value: HazardLocationKind }> = [
  { label: 'Corridor', value: 'edge' },
  { label: 'Zone', value: 'zone' },
  { label: 'Station', value: 'endpoint' },
];

const HAZARD_ICONS: Record<HazardType, LucideIcon> = {
  LIQUID_SPILL: Droplets,
  FALLEN_CARGO: PackageX,
  FACILITY_WORK: Wrench,
  FORKLIFT_TRAFFIC: Truck,
  OTHER: AlertCircle,
};

const TRANSITION_LABELS: Record<string, string> = {
  ACKNOWLEDGED: 'Acknowledge',
  IN_PROGRESS: 'Start Work',
  RESOLVED: 'Resolve',
  CLOSED: 'Close Issue',
};

const formatDateTime = (value?: string | null) =>
  value
    ? new Date(value).toLocaleString(getLanguage() === 'vi' ? 'vi-VN' : 'en-GB', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    })
    : '—';

function locationIconFor(kind: HazardLocationKind): LucideIcon {
  if (kind === 'edge') return Route;
  if (kind === 'zone') return Layers;
  return MapPin;
}

function locationSubtitle(kind: HazardLocationKind, option: HazardLocationOption): string {
  if (kind === 'edge') {
    const dir = formatHazardMeta(option.subtitle);
    return dir ? `${option.code} · ${t(dir)}` : option.code;
  }
  if (!option.subtitle) return option.code;
  const [codePart, typePart] = option.subtitle.split(' · ');
  if (typePart) return `${codePart} · ${t(formatHazardMeta(typePart))}`;
  return option.subtitle;
}

export function BlockPathHazardScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const { goBack, params, dockHeight } = useNavigation();
  const client = useQueryClient();

  const canCreate = sessionIs(session, ROLES.everyone);
  const canRead = sessionIs(session, ROLES.everyone);
  const canManage = sessionIs(session, ROLES.adminOrTechnician);

  const initialIssueId = typeof params?.issueId === 'string' ? params.issueId : '';
  const initialKind: HazardLocationKind =
    params?.locationKind === 'zone' || params?.locationKind === 'endpoint' || params?.locationKind === 'edge'
      ? params.locationKind
      : 'edge';
  const initialLocationId = typeof params?.locationId === 'string' ? params.locationId : '';

  const [inspectIssueId, setInspectIssueId] = useState(initialIssueId);
  const [locationKind, setLocationKind] = useState<HazardLocationKind>(initialKind);
  const [selectedLocationId, setSelectedLocationId] = useState(initialLocationId);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [locationSearch, setLocationSearch] = useState('');
  const [hazardType, setHazardType] = useState<HazardType>('LIQUID_SPILL');
  const [severity, setSeverity] = useState<IssueSeverity>('HIGH');
  const [description, setDescription] = useState('');
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittedTicket, setSubmittedTicket] = useState<IssueReportResponse | null>(null);

  const [resolutionNote, setResolutionNote] = useState('');
  const [transitionBusy, setTransitionBusy] = useState<string | null>(null);
  const [transitionError, setTransitionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const requestRef = useRef<{ fingerprint: string; requestId: string }>({
    fingerprint: '',
    requestId: createHazardRequestId(),
  });

  useEffect(() => {
    setInspectIssueId(initialIssueId);
    setSubmittedTicket(null);
    setTransitionError(null);
    setResolutionNote('');
  }, [initialIssueId]);

  useEffect(() => {
    if (params?.locationKind === 'zone' || params?.locationKind === 'endpoint' || params?.locationKind === 'edge') {
      setLocationKind(params.locationKind);
    }
    if (typeof params?.locationId === 'string' && params.locationId) {
      setSelectedLocationId(params.locationId);
    }
  }, [params?.locationKind, params?.locationId]);

  const mapQuery = useQuery({
    queryKey: ['hazard-map-locations', session?.id],
    queryFn: async ({ signal }) => {
      const context = await getOperatingContext();
      const map = await getMapVersionDetail(context.map.id, signal);
      return { context, map };
    },
    enabled: Boolean(session?.id && canCreate),
  });

  const activeIssueId = submittedTicket?.id || inspectIssueId;
  const issueQuery = useQuery({
    queryKey: ['hazard-issue-detail', session?.id, activeIssueId],
    queryFn: ({ signal }) => getIssue(activeIssueId, signal),
    enabled: Boolean(session?.id && canRead && activeIssueId),
  });

  const recentHazardsQuery = useQuery({
    queryKey: ['recent-warehouse-hazards', session?.id],
    queryFn: ({ signal }) => listIssues({ take: 20 }, signal),
    enabled: Boolean(session?.id && canRead && !activeIssueId),
  });

  const locations = useMemo(
    () => collectMapHazardLocations(mapQuery.data?.map),
    [mapQuery.data?.map],
  );

  const activeLocationOptions =
    locations[locationKind === 'edge' ? 'edges' : locationKind === 'zone' ? 'zones' : 'endpoints'];

  useEffect(() => {
    if (!mapQuery.data) return;
    if (!activeLocationOptions.length) {
      if (selectedLocationId) setSelectedLocationId('');
      return;
    }
    if (!activeLocationOptions.some((item) => item.id === selectedLocationId)) {
      setSelectedLocationId(activeLocationOptions[0].id);
    }
  }, [mapQuery.data, activeLocationOptions, selectedLocationId]);

  useEffect(() => {
    if (!mapQuery.data) return;
    if (!locations.edges.length && locationKind === 'edge') {
      if (locations.zones.length) setLocationKind('zone');
      else if (locations.endpoints.length) setLocationKind('endpoint');
    }
  }, [mapQuery.data, locations.edges.length, locations.zones.length, locations.endpoints.length, locationKind]);

  const selectedLocation = useMemo(
    () => activeLocationOptions.find((item) => item.id === selectedLocationId) ?? null,
    [activeLocationOptions, selectedLocationId],
  );

  const filteredLocations = useMemo(() => {
    const q = locationSearch.trim().toLowerCase();
    if (!q) return activeLocationOptions;
    return activeLocationOptions.filter((loc) => {
      const title = formatHazardLocationTitle(loc).toLowerCase();
      return (
        title.includes(q) ||
        loc.code.toLowerCase().includes(q) ||
        (loc.subtitle ?? '').toLowerCase().includes(q)
      );
    });
  }, [activeLocationOptions, locationSearch]);

  const activeIssue = issueQuery.data ?? submittedTicket;
  const recentHazards = useMemo(
    () => (recentHazardsQuery.data?.items ?? []).filter((item) => Boolean(item.hazard)),
    [recentHazardsQuery.data?.items],
  );

  const handleSubmit = async () => {
    const mapId = mapQuery.data?.map.id;
    const trimmedDesc = description.trim();
    if (!canCreate || submitBusy || !mapId) return;
    if (!selectedLocationId) {
      setSubmitError(t('Select a corridor edge, work zone, or station endpoint on the published map.'));
      return;
    }
    if (!trimmedDesc) {
      setSubmitError(t('Description is required.'));
      return;
    }

    const fingerprint = hazardPayloadFingerprint({
      mapVersionId: mapId,
      locationKind,
      locationId: selectedLocationId,
      hazardType,
      severity,
      description: trimmedDesc,
    });
    if (requestRef.current.fingerprint !== fingerprint) {
      requestRef.current = { fingerprint, requestId: createHazardRequestId() };
    }

    triggerHaptic('tap');
    setSubmitBusy(true);
    setSubmitError(null);
    try {
      const created = await reportWarehouseHazard(
        buildHazardRequestBody(requestRef.current.requestId, {
          mapVersionId: mapId,
          locationKind,
          locationId: selectedLocationId,
          hazardType,
          severity,
          description: trimmedDesc,
        }),
      );
      if (!mountedRef.current) return;
      triggerHaptic('success');
      requestRef.current = { fingerprint: '', requestId: createHazardRequestId() };
      setSubmittedTicket(created);
      setInspectIssueId(created.id);
      setDescription('');
      void client.invalidateQueries({ queryKey: ['recent-warehouse-hazards'] });
      void client.invalidateQueries({ queryKey: ['notification-inbox'] });
    } catch (failure) {
      if (!mountedRef.current) return;
      triggerHaptic('error');
      setSubmitError(
        getUserErrorMessage(
          failure,
          'Could not submit the hazard report. You can safely retry without creating duplicates.',
        ),
      );
    } finally {
      if (mountedRef.current) setSubmitBusy(false);
    }
  };

  const handleTransition = async (targetStatus: IssueStatus) => {
    if (!activeIssue || !canManage || transitionBusy) return;
    if (targetStatus === 'RESOLVED' && !resolutionNote.trim()) {
      setTransitionError(t('Enter a resolution note up to 1000 characters.'));
      return;
    }
    triggerHaptic('tap');
    setTransitionBusy(targetStatus);
    setTransitionError(null);
    try {
      const updated = await transitionIssue(activeIssue.id, {
        status: targetStatus,
        expectedVersion: activeIssue.version,
        resolution: targetStatus === 'RESOLVED' ? resolutionNote.trim() : null,
      });
      if (!mountedRef.current) return;
      triggerHaptic('success');
      if (submittedTicket?.id === updated.id) {
        setSubmittedTicket(updated);
      }
      client.setQueryData(['hazard-issue-detail', session?.id, updated.id], updated);
      setResolutionNote('');
      void client.invalidateQueries({ queryKey: ['recent-warehouse-hazards'] });
    } catch (failure) {
      if (!mountedRef.current) return;
      triggerHaptic('error');
      setTransitionError(getUserErrorMessage(failure, 'Issue could not be updated. Refresh and try again.'));
      void issueQuery.refetch();
    } finally {
      if (mountedRef.current) setTransitionBusy(null);
    }
  };

  const startNewReport = useCallback(() => {
    triggerHaptic('tap');
    setInspectIssueId('');
    setSubmittedTicket(null);
    setSubmitError(null);
    setTransitionError(null);
    setResolutionNote('');
  }, []);

  const handleBack = useCallback(() => {
    if (submitBusy || transitionBusy) return;
    if (!initialIssueId && activeIssueId && !submittedTicket) {
      startNewReport();
      return;
    }
    goBack();
  }, [submitBusy, transitionBusy, initialIssueId, activeIssueId, submittedTicket, startNewReport, goBack]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    if (!submitBusy && !transitionBusy && (initialIssueId || !activeIssueId || Boolean(submittedTicket))) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      handleBack();
      return true;
    });
    return () => sub.remove();
  }, [submitBusy, transitionBusy, initialIssueId, activeIssueId, submittedTicket, handleBack]);

  const LocationKindIcon = locationIconFor(locationKind);
  const pickerTitle =
    locationKind === 'edge'
      ? 'Select Corridor'
      : locationKind === 'zone'
      ? 'Select Zone'
      : 'Select Station';

  return (
    <View style={styles.container}>
      <SubScreenHeader
        label={mapQuery.data?.map ? t('{code} · Safety', { code: mapQuery.data.map.code }) : 'Floor Safety'}
        title={activeIssueId ? 'Hazard Ticket' : 'Report Hazard'}
        onBack={handleBack}
        rightAction={
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              if (activeIssueId) void issueQuery.refetch();
              if (canCreate) void mapQuery.refetch();
              if (canRead && !activeIssueId) void recentHazardsQuery.refetch();
            }}
            hitSlop={6}
            style={({ pressed }) => [styles.refreshBtn, pressed && styles.pressedScale]}
            accessibilityRole="button"
            accessibilityLabel={t('Refresh')}
          >
            <RefreshCw size={17} color={colors.textPrimary} strokeWidth={2} />
          </Pressable>
        }
      />

      <KeyboardAvoidingBody
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: dockReservedSpace(dockHeight) + 28 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {activeIssueId ? (
          issueQuery.isPending && !activeIssue ? (
            <View style={styles.groupCard}>
              <View style={styles.loadingRow}>
                <Text variant="bodyMedium" color="textSecondary">Loading…</Text>
              </View>
            </View>
          ) : issueQuery.isError && !activeIssue ? (
            <EmptyState
              icon={AlertTriangle}
              tone="danger"
              title="Hazard ticket not found."
              message={getUserErrorMessage(issueQuery.error, 'Could not read issue details from the server.')}
              actionTitle={canCreate ? 'Report New Hazard' : 'Retry'}
              onAction={() => {
                if (canCreate) startNewReport();
                else void issueQuery.refetch();
              }}
            />
          ) : activeIssue ? (
            <View style={styles.stack}>
              {/* Ticket Summary Header Card */}
              <View style={styles.groupCard}>
                <View style={styles.ticketHeader}>
                  <View style={styles.ticketBadge}>
                    <ShieldAlert size={19} color={colors.dangerText} strokeWidth={2} />
                  </View>
                  <View style={styles.flexText}>
                    <Text variant="headline" numberOfLines={1}>
                      {t(hazardTypeLabel(activeIssue.hazard?.hazardType))}
                    </Text>
                    <Text variant="caption" color="textMuted" style={styles.monoCaption}>
                      {activeIssue.code}
                    </Text>
                  </View>
                  <StatusPill status={activeIssue.status} size="sm" dot />
                </View>

                <View style={styles.hairline} />

                <View style={styles.metaRow}>
                  <Text variant="caption" color="textMuted">Location</Text>
                  <Text variant="caption" color="textPrimary" style={styles.monoValue} numberOfLines={1}>
                    {activeIssue.hazard?.locationCode || '—'}
                  </Text>
                </View>
                <View style={styles.hairlineInset} />
                <View style={styles.metaRow}>
                  <Text variant="caption" color="textMuted">Severity</Text>
                  <StatusPill
                    status={activeIssue.severity}
                    tone={hazardSeverityTone(activeIssue.severity)}
                    size="sm"
                  />
                </View>
                <View style={styles.hairlineInset} />
                <View style={styles.metaRow}>
                  <Text variant="caption" color="textMuted">Reported</Text>
                  <Text variant="caption" color="textPrimary" fontWeight="500">
                    {formatDateTime(activeIssue.reportedAt)}
                  </Text>
                </View>

                <View style={styles.hairline} />

                <View style={styles.descriptionBlock}>
                  <Text variant="body" color="textPrimary">{activeIssue.description}</Text>
                </View>

                {activeIssue.resolution ? (
                  <>
                    <View style={styles.hairline} />
                    <View style={styles.resolutionBlock}>
                      <Text variant="caption" color="infoText" fontWeight="600">
                        {t('Resolution: {text}', { text: activeIssue.resolution })}
                      </Text>
                    </View>
                  </>
                ) : null}
              </View>

              {/* Evidence Photos */}
              <View style={styles.groupCard}>
                <View style={styles.cardPad}>
                  <IssuePhotoSection
                    issue={activeIssue}
                    canUpload={
                      canCreate &&
                      (session?.role !== 'STAFF' ||
                        activeIssue.reportedBy === session?.id ||
                        activeIssue.assigneeId === session?.id)
                    }
                    onUploaded={(updated) => {
                      if (submittedTicket?.id === updated.id) {
                        setSubmittedTicket(updated);
                      }
                      client.setQueryData(['hazard-issue-detail', session?.id, updated.id], updated);
                    }}
                    onRefreshIssue={canRead ? () => issueQuery.refetch() : undefined}
                  />
                </View>
              </View>

              {/* Admin / Technician Transitions */}
              {canManage && activeIssue.allowedTransitions.length > 0 ? (
                <View style={styles.section}>
                  <Text variant="caption" color="textMuted" style={styles.sectionCaption}>
                    Transition Status
                  </Text>
                  <View style={[styles.groupCard, styles.cardPad, { gap: 12 }]}>
                    {activeIssue.allowedTransitions.includes('RESOLVED') ? (
                      <TextField
                        label="Resolution Note"
                        value={resolutionNote}
                        onChangeText={setResolutionNote}
                        placeholder="Describe how the floor hazard was cleared"
                        maxLength={1000}
                        editable={!transitionBusy}
                      />
                    ) : null}
                    {transitionError ? (
                      <Text variant="caption" color="dangerText">{transitionError}</Text>
                    ) : null}
                    <View style={styles.actionRow}>
                      {activeIssue.allowedTransitions.map((nextStatus) => (
                        <Button
                          key={nextStatus}
                          title={TRANSITION_LABELS[nextStatus] || nextStatus}
                          variant={nextStatus === 'RESOLVED' ? 'primary' : 'outline'}
                          size="sm"
                          loading={transitionBusy === nextStatus}
                          disabled={!!transitionBusy}
                          onPress={() => {
                            void handleTransition(nextStatus as IssueStatus);
                          }}
                          style={styles.flexBtn}
                        />
                      ))}
                    </View>
                  </View>
                </View>
              ) : null}

              {canCreate ? (
                <Button
                  title="Report New Hazard"
                  variant="outline"
                  size="md"
                  fullWidth
                  onPress={startNewReport}
                />
              ) : null}
            </View>
          ) : null
        ) : !canCreate ? (
          <EmptyState
            icon={ShieldAlert}
            tone="warning"
            title="Hazard Report Unavailable"
            message="You do not have permission to report warehouse hazards."
            actionTitle="Go Back"
            onAction={goBack}
          />
        ) : (
          <View style={styles.stack}>
            {/* Section 1: Compact Location Selector */}
            <View style={styles.section}>
              <Text variant="caption" color="textMuted" style={styles.sectionCaption}>
                Location
              </Text>
              <View style={styles.groupCard}>
                <View style={styles.segmentWrap}>
                  <SegmentedControl
                    options={LOCATION_KIND_OPTIONS}
                    value={locationKind}
                    onChange={(next) => {
                      triggerHaptic('tap');
                      setLocationKind(next);
                      setLocationSearch('');
                    }}
                    size="sm"
                    accessibilityLabel="Location"
                  />
                </View>

                <View style={styles.hairline} />

                {mapQuery.isPending ? (
                  <View style={styles.loadingRow}>
                    <Text variant="caption" color="textSecondary">Loading…</Text>
                  </View>
                ) : mapQuery.isError ? (
                  <View style={styles.cardPad}>
                    <EmptyState
                      compact
                      tone="warning"
                      title="Hazard Report Unavailable"
                      message={getUserErrorMessage(mapQuery.error, 'Could not load map locations.')}
                      actionTitle="Retry"
                      onAction={() => {
                        void mapQuery.refetch();
                      }}
                    />
                  </View>
                ) : activeLocationOptions.length === 0 ? (
                  <View style={styles.emptyInlineRow}>
                    <AlertTriangle size={15} color={colors.warningText} />
                    <Text variant="caption" color="warningText" style={styles.flexText}>
                      No active locations found for this category on the published map.
                    </Text>
                  </View>
                ) : selectedLocation ? (
                  <Pressable
                    disabled={submitBusy}
                    onPress={() => {
                      triggerHaptic('tap');
                      setLocationSearch('');
                      setPickerOpen(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={t('Change selected location')}
                    style={({ pressed }) => [styles.locationTrigger, pressed && styles.rowPressed]}
                  >
                    <View style={styles.locationIconBox}>
                      <LocationKindIcon size={17} color={colors.primaryText} strokeWidth={1.95} />
                    </View>
                    <View style={styles.flexText}>
                      <Text variant="bodyMedium" fontWeight="600" numberOfLines={1}>
                        {formatHazardLocationTitle(selectedLocation)}
                      </Text>
                      <Text variant="caption" color="textMuted" style={styles.monoCaption} numberOfLines={1}>
                        {locationSubtitle(locationKind, selectedLocation)}
                      </Text>
                    </View>
                    <View style={styles.triggerRight}>
                      <ChevronRight size={17} color={colors.textMuted} strokeWidth={2} />
                    </View>
                  </Pressable>
                ) : null}
              </View>
            </View>

            {/* Section 2: Hazard Type (Compact Tactile Icon Grid) */}
            <View style={styles.section}>
              <Text variant="caption" color="textMuted" style={styles.sectionCaption}>
                Hazard Type
              </Text>
              <View style={styles.typeGrid}>
                {HAZARD_TYPE_OPTIONS.map((item) => {
                  const selected = hazardType === item.value;
                  const IconCmp = HAZARD_ICONS[item.value];
                  return (
                    <Pressable
                      key={item.value}
                      disabled={submitBusy}
                      onPress={() => {
                        triggerHaptic('tap');
                        setHazardType(item.value);
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.typeChip,
                        selected && styles.typeChipSelected,
                        pressed && styles.pressedScale,
                      ]}
                    >
                      <View style={[styles.typeIconSlot, selected && styles.typeIconSlotSelected]}>
                        <IconCmp
                          size={15}
                          color={selected ? colors.dangerText : colors.textSecondary}
                          strokeWidth={selected ? 2.15 : 1.9}
                        />
                      </View>
                      <Text
                        variant="caption"
                        color={selected ? 'dangerText' : 'textPrimary'}
                        fontWeight={selected ? '700' : '600'}
                        numberOfLines={2}
                        style={styles.typeLabel}
                      >
                        {t(item.label)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Section 3: Severity & Description */}
            <View style={styles.section}>
              <Text variant="caption" color="textMuted" style={styles.sectionCaption}>
                Severity & Details
              </Text>
              <View style={styles.groupCard}>
                <View style={styles.severityWrap}>
                  <SegmentedControl
                    options={HAZARD_SEVERITY_OPTIONS}
                    value={severity}
                    onChange={(next) => {
                      triggerHaptic('tap');
                      setSeverity(next);
                    }}
                    size="sm"
                    accessibilityLabel="Severity"
                  />
                </View>

                <View style={styles.hairline} />

                <View style={styles.noteFieldWrap}>
                  <View style={styles.noteLabelRow}>
                    <Text variant="caption" color="textSecondary" fontWeight="600">
                      Description
                    </Text>
                    {description.length > 0 ? (
                      <Text variant="caption" color="textMuted" style={styles.charCount}>
                        {`${description.length}/2000`}
                      </Text>
                    ) : null}
                  </View>
                  <TextInput
                    value={description}
                    onChangeText={(value) => {
                      setDescription(value);
                      if (submitError) setSubmitError(null);
                    }}
                    placeholder={t('Describe physical location and hazard details...')}
                    placeholderTextColor={colors.textMuted}
                    multiline
                    numberOfLines={3}
                    maxLength={2000}
                    editable={!submitBusy}
                    textAlignVertical="top"
                    accessibilityLabel={t('Description')}
                    style={styles.noteInput}
                  />
                </View>
              </View>
            </View>

            {submitError ? (
              <View style={styles.dangerBanner} accessibilityRole="alert">
                <AlertCircle size={16} color={colors.dangerText} style={styles.bannerIcon} />
                <Text variant="caption" color="dangerText" style={styles.flexText}>
                  {submitError}
                </Text>
              </View>
            ) : null}

            {/* Primary Submit Action + Quiet Footnote */}
            <View style={styles.ctaGroup}>
              <Button
                title="Report Warehouse Hazard"
                icon={AlertTriangle}
                variant="danger"
                size="lg"
                loading={submitBusy}
                disabled={submitBusy || !mapQuery.data?.map.id || !selectedLocationId}
                fullWidth
                onPress={() => {
                  void handleSubmit();
                }}
              />
              <View style={styles.footnoteRow}>
                <Info size={13} color={colors.textMuted} strokeWidth={1.9} style={styles.footnoteIcon} />
                <Text variant="caption" color="textMuted" style={styles.footnoteText}>
                  Logs a safety ticket and notifies warehouse staff. Photos can be attached on the next screen.
                </Text>
              </View>
            </View>

            {/* Recent Warehouse Hazards */}
            {canRead && recentHazards.length > 0 ? (
              <View style={styles.section}>
                <Text variant="caption" color="textMuted" style={styles.sectionCaption}>
                  {t('Recent Warehouse Hazards ({count})', { count: recentHazards.length })}
                </Text>
                <View style={styles.groupCard}>
                  {recentHazards.map((item, idx) => (
                    <React.Fragment key={item.id}>
                      {idx > 0 ? <View style={styles.hairlineInset} /> : null}
                      <Pressable
                        onPress={() => {
                          triggerHaptic('tap');
                          setInspectIssueId(item.id);
                        }}
                        accessibilityRole="button"
                        style={({ pressed }) => [styles.recentRow, pressed && styles.rowPressed]}
                      >
                        <View style={styles.flexText}>
                          <View style={styles.recentTopLine}>
                            <Text variant="bodyMedium" fontWeight="600" numberOfLines={1} style={styles.recentCode}>
                              {item.hazard?.locationCode || item.code}
                            </Text>
                            <Text variant="caption" color="textMuted" numberOfLines={1}>
                              · {t(hazardTypeLabel(item.hazard?.hazardType))}
                            </Text>
                          </View>
                          <Text variant="caption" color="textSecondary" numberOfLines={1}>
                            {item.description}
                          </Text>
                        </View>
                        <View style={styles.triggerRight}>
                          <StatusPill status={item.status} size="sm" dot />
                          <ChevronRight size={15} color={colors.textMuted} />
                        </View>
                      </Pressable>
                    </React.Fragment>
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>
      </KeyboardAvoidingBody>

      {/* Location Picker Sheet */}
      {pickerOpen ? (
        <BottomSheet
          onClose={() => setPickerOpen(false)}
          accessibilityLabel={t(pickerTitle)}
          autoHeight
        >
          <View style={styles.sheetBody}>
            <View style={styles.sheetHeader}>
              <Text variant="headline">{pickerTitle}</Text>
              <View style={styles.countChip}>
                <Text variant="caption" color="textSecondary" style={styles.countChipText}>
                  {`${activeLocationOptions.length}`}
                </Text>
              </View>
            </View>

            {activeLocationOptions.length > 5 ? (
              <View style={styles.searchBox}>
                <Search size={15} color={colors.textMuted} />
                <TextInput
                  value={locationSearch}
                  onChangeText={setLocationSearch}
                  placeholder={t('Filter by name or code…')}
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.searchInput}
                />
              </View>
            ) : null}

            <ScrollView style={styles.sheetList} keyboardShouldPersistTaps="handled">
              {filteredLocations.length === 0 ? (
                <View style={styles.loadingRow}>
                  <Text variant="caption" color="textMuted">No matching locations.</Text>
                </View>
              ) : (
                filteredLocations.map((loc, idx) => {
                  const selected = loc.id === selectedLocationId;
                  return (
                    <React.Fragment key={loc.id}>
                      {idx > 0 ? <View style={styles.hairline} /> : null}
                      <Pressable
                        onPress={() => {
                          triggerHaptic('tap');
                          setSelectedLocationId(loc.id);
                          setPickerOpen(false);
                        }}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        style={({ pressed }) => [
                          styles.sheetRow,
                          selected && styles.sheetRowSelected,
                          pressed && styles.rowPressed,
                        ]}
                      >
                        <View style={styles.flexText}>
                          <Text
                            variant="bodyMedium"
                            color={selected ? 'primaryText' : 'textPrimary'}
                            fontWeight={selected ? '700' : '600'}
                            numberOfLines={1}
                          >
                            {formatHazardLocationTitle(loc)}
                          </Text>
                          <Text variant="caption" color="textMuted" style={styles.monoCaption} numberOfLines={1}>
                            {locationSubtitle(locationKind, loc)}
                          </Text>
                        </View>
                        {selected ? <Check size={17} color={colors.primaryText} strokeWidth={2.4} /> : null}
                      </Pressable>
                    </React.Fragment>
                  );
                })
              )}
            </ScrollView>
          </View>
        </BottomSheet>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.background,
    },
    refreshBtn: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pressedScale: {
      opacity: 0.78,
      transform: [{ scale: 0.97 }],
    },
    rowPressed: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(18, 19, 23, 0.035)',
    },
    scrollContent: {
      paddingHorizontal: 16,
      paddingTop: 16,
      gap: 18,
      maxWidth: 520,
      width: '100%',
      alignSelf: 'center',
    },
    stack: {
      gap: 18,
    },
    section: {
      gap: 8,
    },
    sectionCaption: {
      paddingHorizontal: 4,
      fontSize: 12,
      fontWeight: '600',
      letterSpacing: 0.15,
    },
    groupCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    cardPad: {
      padding: 14,
    },
    hairline: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
    },
    hairlineInset: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 14,
    },
    segmentWrap: {
      padding: 10,
    },
    severityWrap: {
      padding: 10,
    },
    loadingRow: {
      paddingHorizontal: 14,
      paddingVertical: 16,
      alignItems: 'center',
    },
    emptyInlineRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 14,
      paddingVertical: 14,
      backgroundColor: colors.warningBg,
    },
    locationTrigger: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 58,
      paddingHorizontal: 14,
      paddingVertical: 11,
    },
    locationIconBox: {
      width: 36,
      height: 36,
      borderRadius: 10,
      borderCurve: 'continuous',
      backgroundColor: colors.primaryLight,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    triggerRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 0,
    },
    countChip: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: radii.full,
      backgroundColor: colors.surfaceMuted,
    },
    countChipText: {
      fontSize: 11,
      fontWeight: '600',
      fontFamily: typography.fontMono,
    },
    flexText: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    monoCaption: {
      fontFamily: typography.fontMono,
      fontSize: 11.5,
      lineHeight: 15,
    },
    monoValue: {
      fontFamily: typography.fontMono,
      fontWeight: '600',
      flexShrink: 1,
    },
    typeGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    typeChip: {
      flexGrow: 1,
      flexBasis: '47%',
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 9,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      ...shadows.sm,
    },
    typeChipSelected: {
      borderColor: colors.dangerBorder,
      backgroundColor: colors.dangerBg,
    },
    typeIconSlot: {
      width: 28,
      height: 28,
      borderRadius: 8,
      backgroundColor: colors.surfaceSubtle,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    typeIconSlotSelected: {
      backgroundColor: isDark ? 'rgba(255, 69, 58, 0.18)' : 'rgba(220, 38, 38, 0.10)',
    },
    typeLabel: {
      flex: 1,
      fontSize: 13,
      lineHeight: 17,
    },
    noteFieldWrap: {
      paddingHorizontal: 14,
      paddingTop: 10,
      paddingBottom: 12,
      gap: 6,
    },
    noteLabelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    charCount: {
      fontFamily: typography.fontMono,
      fontSize: 11,
    },
    noteInput: {
      minHeight: 74,
      fontSize: 14.5,
      lineHeight: 20,
      fontFamily: typography.fontSans,
      color: colors.textPrimary,
      padding: 0,
    },
    dangerBanner: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
      backgroundColor: colors.dangerBg,
    },
    bannerIcon: {
      marginTop: 1,
      flexShrink: 0,
    },
    ctaGroup: {
      gap: 10,
    },
    footnoteRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 6,
      paddingHorizontal: 4,
    },
    footnoteIcon: {
      marginTop: 2,
      flexShrink: 0,
    },
    footnoteText: {
      flex: 1,
      fontSize: 12,
      lineHeight: 16,
    },
    recentRow: {
      minHeight: 54,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    recentTopLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    recentCode: {
      fontFamily: typography.fontMono,
      fontSize: 13,
      flexShrink: 1,
    },
    ticketHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 14,
    },
    ticketBadge: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.dangerBg,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 11,
    },
    descriptionBlock: {
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    resolutionBlock: {
      paddingHorizontal: 14,
      paddingVertical: 11,
      backgroundColor: colors.infoBg,
    },
    actionRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    flexBtn: {
      flexGrow: 1,
      minWidth: 120,
    },
    sheetBody: {
      paddingHorizontal: 16,
      paddingTop: 4,
      paddingBottom: 16,
    },
    sheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 12,
    },
    searchBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      height: 40,
      paddingHorizontal: 12,
      marginBottom: 10,
      borderRadius: radii.md,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
    },
    searchInput: {
      flex: 1,
      minWidth: 0,
      fontSize: 14,
      fontFamily: typography.fontSans,
      color: colors.textPrimary,
      padding: 0,
    },
    sheetList: {
      maxHeight: 340,
    },
    sheetRow: {
      minHeight: 54,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: 10,
      paddingVertical: 10,
      borderRadius: radii.sm,
    },
    sheetRowSelected: {
      backgroundColor: colors.primaryLight,
    },
  });
