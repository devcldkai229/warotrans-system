import { WarehouseMapLayer } from '../../shared/components/WarehouseMapLayer';
import { getMapVersionDetail } from '../../shared/api';
import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusPill, Text } from '../../shared/ui';
import { RefreshCw } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { t } from '../../shared/i18n';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { BatteryIndicator, OnlineBadge } from '../../shared/ui/RobotBadges';
import { robotStatusLabel } from '../../shared/maps/robotLabels';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { ThemeColors } from '../../shared/theme/colors';
import { dockReservedSpace } from '../../shared/theme/layout';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useScreenKeepAwake } from '../../shared/utils/useScreenKeepAwake';

import { useRealtimeEvents } from '../../shared/realtime';
import { getJobDetail, localizeRobot } from '../../shared/api';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { formatPlaceDisplayName, mapJobDetailToAppJobItem } from '../jobs/jobData';
import { useAuth } from '../auth/authContext';
import { useMapFleet } from '../../shared/maps/hooks/useMapFleet';
import { mapRobotState } from '../../shared/maps/mapTelemetry';

const SHEET_GAP = 8;
const DOCK_ZONE_GAP = 12;
const SHEET_FALLBACK_HEIGHT = 124;

export function JobLiveMapScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  useScreenKeepAwake('job-live-map', true);
  const insets = useSafeAreaInsets();
  const { session } = useAuth();
  const { params, dockHeight, goBack, navigate } = useNavigation();
  const { lastJobUpdate } = useRealtimeEvents();
  const dockInset = dockReservedSpace(dockHeight);
  const [sheetHeight, setSheetHeight] = useState(0);
  const sheetBottom = Math.max(insets.bottom, SHEET_GAP);
  const dockZoneBottom = sheetBottom + (sheetHeight || SHEET_FALLBACK_HEIGHT) + DOCK_ZONE_GAP;
  const initialRobotParam =
    typeof params?.robotId === 'string' && params.robotId !== 'Unassigned' ? params.robotId : '';
  const [selectedRobot, setSelectedRobot] = useState<string>(initialRobotParam);
  const [endpointSheetOpen, setEndpointSheetOpen] = useState(false);
  const [toastFeedback, setToastFeedback] = useState<string | null>(null);
  const jobId = params?.jobId || '';
  const job = useQuery({ queryKey: ['live-map-job', jobId], queryFn: () => getJobDetail(jobId), enabled: !!jobId, refetchInterval: 5_000 });
  const fleet = useMapFleet(session?.id || '');
  const mapId = job.data?.mapVersionId;
  const mapQuery = useQuery({ queryKey: ['live-map-detail', mapId], queryFn: () => getMapVersionDetail(mapId!), enabled: !!mapId });
  const activeMap = mapQuery.data && mapQuery.data.id === mapId ? mapQuery.data : null;
  const fleetRobots = fleet.robots;
  const liveJob = job.data ? mapJobDetailToAppJobItem(job.data) : null;
  const places = usePlaceDirectory();
  const mapError = job.error?.message || mapQuery.error?.message || fleet.error?.message || (!jobId ? 'Open a job to view its map.' : null);
  const route = params?.route || t('No Job Selected');
  const headerJobNo = liveJob?.jobNo || jobId;
  const topBanner = toastFeedback
    ? { text: toastFeedback, tone: 'info' as const }
    : mapError
      ? { text: mapError, tone: 'danger' as const }
      : null;
  const formattedRoute = liveJob && (liveJob.sourceEndpointCode || liveJob.destinationEndpointCode)
    ? `${formatPlaceDisplayName(places, liveJob.sourceEndpointCode, t('Pick-up'))} → ${formatPlaceDisplayName(places, liveJob.destinationEndpointCode, t('Drop-off'))}`
    : route;

  useEffect(() => {
    if (lastJobUpdate?.jobId === jobId) void job.refetch();
  }, [lastJobUpdate, jobId, job.refetch]);

  useEffect(() => { setSelectedRobot(initialRobotParam); }, [jobId, initialRobotParam]);

  useEffect(() => {
    const robots = fleet.data?.items || [];
    const requested = initialRobotParam
      ? robots.find(robot => robot.id === initialRobotParam || robot.code === initialRobotParam)
      : undefined;
    const assigned = robots.find(robot => robot.id === job.data?.contextValues?.assignedRobotId);
    setSelectedRobot(current => {
      if (current) {
        const match = robots.find(robot => (robot.code === current || robot.id === current) && (!mapId || robot.currentMapVersionId === mapId));
        if (match) return match.code;
      }
      return assigned?.code || requested?.code || '';
    });
  }, [fleet.data, job.data, initialRobotParam, mapId]);

  // SignalR refreshes the complete snapshot; it never joins an event pose to an older map ID.
  const telemetry = selectedRobot
    ? fleetRobots.find(robot => robot.code === selectedRobot && (!activeMap?.id || robot.currentMapVersionId === activeMap.id))
    : undefined;
  const telemetryState = telemetry && activeMap ? mapRobotState(telemetry, activeMap, Date.now(), fleet.updateMode) : null;
  const lastReported = telemetryState?.lastReported;
  const handleRefresh = async () => {
    if (!jobId) { setToastFeedback('Open a job to view its map.'); return; }
    triggerHaptic('tap');
    const results = await Promise.all([job.refetch(), fleet.refetch(), ...(mapId ? [mapQuery.refetch()] : [])]);
    setToastFeedback(results.some(result => result.isError) ? 'Map refresh failed. Try again.' : 'Map snapshot refreshed.');
  };
  useEffect(() => {
    if (!toastFeedback) return;
    const timer = setTimeout(() => setToastFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [toastFeedback]);

  return (
    <View style={styles.container}>
      {/* Safe-Area Aware Industrial SubScreenHeader with Back & Center Actions */}
      <SubScreenHeader
        label={selectedRobot ? t('Tracking {robot}', { robot: selectedRobot }) : t('Live Job')}
        title={headerJobNo.length === 36 ? 'Live Job' : headerJobNo}
        onBack={goBack}
        rightAction={
          <Pressable
            onPress={() => { void handleRefresh(); }}
            style={({ pressed }) => [
              styles.headerLocateBtn,
              pressed && styles.headerLocateBtnPressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel="Refresh map snapshot"
          >
            <RefreshCw size={20} color={colors.textPrimary} />
          </Pressable>
        }
      />

      <View style={styles.mapViewport}>
        {topBanner && (
          <View style={[styles.toast, topBanner.tone === 'danger' && styles.toastDanger]}>
            <Text variant="caption" fontWeight="600" color={topBanner.tone === 'danger' ? 'dangerText' : 'darkActionText'}>
              {t(topBanner.text)}
            </Text>
          </View>
        )}

        <WarehouseMapLayer map={activeMap} robots={fleetRobots}
          onLocalizeRobot={sessionIs(session, ROLES.everyone)
            ? async (robotId, endpointId) => { await localizeRobot(robotId, endpointId); setToastFeedback('Localize command accepted.'); void fleet.refetch(); }
            : undefined}
          onManualDrive={sessionIs(session, ROLES.adminOrTechnician)
            ? (robotId) => navigate('manual_drive', { robotId })
            : undefined}
          jobContext={liveJob && (!liveJob.mapVersionId || liveJob.mapVersionId === activeMap?.id)
            ? {
                jobId: job.data?.id ?? jobId,
                status: job.data?.status ?? liveJob.status,
                robotId:
                  typeof job.data?.contextValues?.assignedRobotId === 'string'
                    ? job.data.contextValues.assignedRobotId
                    : telemetry?.id ?? null,
                pickupCode: liveJob.sourceEndpointCode,
                dropoffCode: liveJob.destinationEndpointCode,
                robotCode: liveJob.robot && liveJob.robot !== 'Unassigned' ? liveJob.robot : undefined,
              }
            : undefined}
          selectedRobot={selectedRobot} onSelectRobot={setSelectedRobot} updateMode={fleet.updateMode} loading={!!jobId && (job.isPending || mapQuery.isEnabled && mapQuery.isPending)} contentInsets={{ top: 0, bottom: dockZoneBottom }}
          floatingSheetBottom={sheetBottom} onEndpointSheetOpenChange={setEndpointSheetOpen} />

        {/* Telemetry Bottom Sheet */}
        {!endpointSheetOpen ? (
        <View
          style={[styles.telemetrySheet, { bottom: sheetBottom }]}
          onLayout={(event) => setSheetHeight(event.nativeEvent.layout.height)}
        >
          <View style={styles.sheetTop}>
            <View style={styles.sheetTitleCol}>
              <Text variant="headline" style={styles.sheetRobotId} numberOfLines={1}>
                {selectedRobot || t('No robot assigned')}
              </Text>
              <Text variant="caption" color="textSecondary" style={styles.sheetRoute} numberOfLines={1}>
                {formattedRoute}
              </Text>
            </View>
            {telemetry ? <OnlineBadge online={!!telemetry.isOnline} /> : <OnlineBadge online={false} label="No robot" />}
          </View>

          {/* Metric Columns */}
          <View style={styles.metricRow}>
            <View style={styles.metricCol}>
              <BatteryIndicator percent={telemetry && Number.isFinite(Number(telemetry.batteryPercent)) ? Number(telemetry.batteryPercent) : null} charging={telemetry?.status === 'CHARGING'} />
              <Text variant="caption" color="textMuted" style={styles.metricLabel}>Battery</Text>
            </View>
            <View style={styles.metricCol}>
              <Text variant="bodyMedium" fontWeight="700" style={styles.metricVal} numberOfLines={1}>
                {telemetry && Number.isFinite(Number(telemetry.linearVelocity)) ? `${Math.abs(Number(telemetry.linearVelocity)).toFixed(2)} m/s` : '—'}
              </Text>
              <Text variant="caption" color="textMuted" style={styles.metricLabel}>Speed</Text>
            </View>
            <View style={[styles.metricCol, { borderRightWidth: 0 }]}>
              <StatusPill
                status={telemetry?.status ?? 'UNKNOWN'}
                label={t(robotStatusLabel(telemetry?.status))}
                size="sm"
                dot
                pulse={telemetry?.status === 'EXECUTING' || telemetry?.status === 'ERROR'}
                style={styles.statusPillCentered}
              />
              <Text variant="caption" color="textMuted" style={styles.metricLabel}>Status</Text>
            </View>
          </View>
        </View>
        ) : null}
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  headerLocateBtn: {
    width: 44,
    height: 44,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerLocateBtnPressed: {
    backgroundColor: colors.surfaceMuted,
  },
  toast: {
    position: 'absolute',
    top: 56,
    alignSelf: 'center',
    maxWidth: '90%',
    backgroundColor: colors.darkAction,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.pill,
    zIndex: 50,
    ...shadows.float,
  },
  toastDanger: {
    backgroundColor: isDark ? 'rgba(45, 22, 23, 0.95)' : colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  mapViewport: {
    flex: 1,
    backgroundColor: colors.mapBackground,
    position: 'relative',
    overflow: 'hidden',
  },
  telemetrySheet: {
    position: 'absolute',
    left: 14,
    right: 14,
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    ...shadows.float,
  },
  sheetTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sheetTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  sheetRobotId: {
    fontFamily: typography.fontMono,
    fontWeight: '700',
  },
  sheetRoute: {
    marginTop: 0,
  },
  metricRow: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    marginTop: 12,
    paddingTop: 12,
  },
  metricCol: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: colors.border,
    paddingHorizontal: 4,
    gap: 4,
  },
  statusPillCentered: {
    alignSelf: 'center',
  },
  metricVal: {
    fontFamily: typography.fontMono,
    fontVariant: ['tabular-nums'],
  },
  metricLabel: {
    marginTop: 0,
  },
});
