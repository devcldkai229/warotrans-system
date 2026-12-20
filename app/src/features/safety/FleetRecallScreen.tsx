import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AlertOctagon,
  AlertTriangle,
  Battery,
  CheckCircle2,
  Compass,
  History,
  Radio,
  RefreshCw,
  ShieldAlert,
  Wifi,
  WifiOff,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { canAccessRobot } from '../../shared/auth/roles';
import { useToast } from '../../shared/context/ToastContext';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { triggerHaptic } from '../../shared/utils/haptics';
import { Button, EmptyState, StatusPill, Text } from '../../shared/ui';
import { useFleetLive, useRealtime } from '../../shared/realtime';
import { emergencyStopRobot, getUserErrorMessage, listRobots, RobotDto } from '../../shared/api';
import { formatBattery } from '../../shared/formatBattery';
import { t } from '../../shared/i18n';
import { humanizeProblemCode } from '../jobs/jobData';

interface RobotUiItem extends Omit<RobotDto, 'status'> {
  status: string;
  stoppedAt?: string;
}

interface RecallAuditEntry {
  id: string;
  robotCode: string;
  reason: string;
  summary: string;
  timestamp: string;
  online: boolean;
}

const nowTimeLabel = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function FleetRecallScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { goBack } = useNavigation();
  const { session } = useAuth();
  const { success: showToastSuccess, error: showToastError } = useToast();
  const { robotConnectivity, isConnected } = useRealtime();
  const robotTelemetry = useFleetLive();

  const [appActive, setAppActive] = useState(
    AppState.currentState !== 'background' && AppState.currentState !== 'inactive',
  );
  const [robots, setRobots] = useState<RobotUiItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [recallingMap, setRecallingMap] = useState<Record<string, boolean>>({});
  const [isRecallingAll, setIsRecallingAll] = useState(false);
  const [auditLog, setAuditLog] = useState<RecallAuditEntry[]>([]);

  const mountedRef = useRef(true);
  const alertOpenRef = useRef(false);
  const auditSeqRef = useRef(1);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const anyRobotStopping = Object.values(recallingMap).some(Boolean);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    if (!isRecallingAll && !anyRobotStopping) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [isRecallingAll, anyRobotStopping]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => sub.remove();
  }, []);

  const invalidateAfterStop = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    void queryClient.invalidateQueries({ queryKey: ['handover-stops-mine'] });
    void queryClient.invalidateQueries({ queryKey: ['job-robot'] });
    void queryClient.invalidateQueries({ queryKey: ['robot-stop-state'] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request'] });
    void queryClient.invalidateQueries({ queryKey: ['transport-request-jobs'] });
  }, [queryClient]);

  const fetchFleet = useCallback(async (showInitialSpinner = false) => {
    if (showInitialSpinner) {
      setIsLoading(true);
      setLoadError(null);
    }
    try {
      const res = await listRobots();
      if (!mountedRef.current) return;
      const activeSession = sessionRef.current;
      if (res && res.items) {
        setRobots(previous =>
          res.items
            .filter(robot => canAccessRobot(activeSession, robot.id))
            .map(robot => {
              const prev = previous.find(item => item.id === robot.id);
              const resumedRunning = robot.status === 'EXECUTING' || robot.status === 'CHARGING';
              return {
                ...robot,
                currentCommandId: robot.currentCommandId ?? null,
                stoppedAt: resumedRunning ? undefined : prev?.stoppedAt,
              };
            }),
        );
      }
      setLoadError(null);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setLoadError(getUserErrorMessage(err, 'Could not load fleet robots.'));
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchFleet(true);
    return () => {
      mountedRef.current = false;
    };
  }, [session?.id, session?.role, fetchFleet]);

  useEffect(() => {
    if (!appActive) return;
    const poll = setInterval(() => { void fetchFleet(false); }, 10000);
    return () => clearInterval(poll);
  }, [appActive, fetchFleet]);

  // Merge backend robot entities with live SignalR telemetry and connectivity updates
  const mergedRobots = useMemo(() => {
    return robots.map((robot) => {
      const liveTelem = robotTelemetry[robot.code];
      const liveConn = robotConnectivity[robot.code];

      return {
        ...robot,
        isOnline: liveConn ? liveConn.isOnline : robot.isOnline,
        status: liveConn?.status || robot.status,
        batteryPercent:
          liveTelem && typeof liveTelem.batteryPercent === 'number'
            ? liveTelem.batteryPercent
            : robot.batteryPercent,
        poseX:
          liveTelem && typeof liveTelem.poseX === 'number'
            ? liveTelem.poseX
            : robot.poseX,
        poseY:
          liveTelem && typeof liveTelem.poseY === 'number'
            ? liveTelem.poseY
            : robot.poseY,
        poseYaw:
          liveTelem && typeof liveTelem.poseYaw === 'number'
            ? liveTelem.poseYaw
            : robot.poseYaw,
        navigationStatus:
          liveTelem?.navigationStatus
            ? (liveTelem.navigationStatus as any)
            : robot.navigationStatus,
      };
    });
  }, [robots, robotTelemetry, robotConnectivity]);

  const handleStopSingle = async (robot: RobotUiItem, reasonText?: string) => {
    if (isRecallingAll || recallingMap[robot.id]) return;
    if (!canAccessRobot(session, robot.id)) {
      showToastError(t('This robot is outside your assigned robot scope.'));
      return;
    }
    const reason = reasonText || 'Software emergency stop from mobile app';
    triggerHaptic('warning');
    setRecallingMap((prev) => ({ ...prev, [robot.id]: true }));

    try {
      const result = await emergencyStopRobot(robot.id, reason);
      if (!mountedRef.current) return;
      triggerHaptic('success');
      showToastSuccess(result.message);

      setAuditLog((prev) => [
        {
          id: `STOP-${String(auditSeqRef.current++).padStart(4, '0')}`,
          robotCode: robot.code,
          reason,
          summary: result.message,
          timestamp: nowTimeLabel(),
          online: result.robotOnline,
        },
        ...prev,
      ]);

      setRobots((prev) =>
        prev.map((r) =>
          r.id === robot.id
            ? { ...r, stoppedAt: nowTimeLabel() }
            : r,
        ),
      );
      invalidateAfterStop();
      void fetchFleet(false);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      triggerHaptic('error');
      showToastError(`${robot.code}: ${getUserErrorMessage(err, 'Emergency stop failed.')}`);
    } finally {
      if (mountedRef.current) {
        setRecallingMap((prev) => ({ ...prev, [robot.id]: false }));
      }
    }
  };

  const confirmStopSingle = (robot: RobotUiItem) => {
    if (isRecallingAll || recallingMap[robot.id] || alertOpenRef.current) return;
    const title = robot.isOnline
      ? t('Emergency Stop · {code}', { code: robot.code })
      : t('Pause & Clear Commands · {code}', { code: robot.code });
    const message = robot.isOnline
      ? t('Stop {code}, pause its active job, and clear open commands? Does not replace a physical E-stop.', { code: robot.code })
      : t('Pause active jobs and clear open commands for offline robot {code}?', { code: robot.code });
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm(message)) {
        void handleStopSingle(robot);
      }
      return;
    }
    alertOpenRef.current = true;
    Alert.alert(
      title,
      message,
      [
        {
          text: t('Cancel'),
          style: 'cancel',
          onPress: () => {
            alertOpenRef.current = false;
          },
        },
        {
          text: robot.isOnline ? t('Emergency Stop') : t('Pause & Clear'),
          style: 'destructive',
          onPress: () => {
            alertOpenRef.current = false;
            if (mountedRef.current) void handleStopSingle(robot);
          },
        },
      ],
      {
        cancelable: true,
        onDismiss: () => {
          alertOpenRef.current = false;
        },
      },
    );
  };

  const handleStopAllRobots = async () => {
    if (isRecallingAll || anyRobotStopping) return;
    triggerHaptic('error');
    setIsRecallingAll(true);

    try {
      const targets = mergedRobots.filter(robot => canAccessRobot(session, robot.id));
      if (!targets.length) {
        showToastError(t('No robots available in your scope to stop.'));
        return;
      }

      const results = await Promise.allSettled(
        targets.map((r) =>
          emergencyStopRobot(r.id, 'Fleet-wide software emergency stop from mobile app'),
        ),
      );
      if (!mountedRef.current) return;

      const accepted: { robot: RobotUiItem; summary: string; online: boolean }[] = [];
      const failed: RobotUiItem[] = [];
      results.forEach((res, index) => {
        if (res.status === 'fulfilled') {
          accepted.push({
            robot: targets[index],
            summary: res.value.message,
            online: res.value.robotOnline,
          });
        } else {
          failed.push(targets[index]);
        }
      });

      if (failed.length) {
        showToastError(t('Stop failed for {codes} · Retry Required', { codes: failed.map((r) => r.code).join(', ') }));
      }
      if (!accepted.length) return;

      triggerHaptic('success');
      showToastSuccess(t('Software emergency stop sent to {count} robot(s).', { count: accepted.length }));

      setAuditLog((prev) => [
        ...accepted.map((entry): RecallAuditEntry => ({
          id: `ALL-${String(auditSeqRef.current++).padStart(4, '0')}`,
          robotCode: entry.robot.code,
          reason: 'Fleet-wide software emergency stop',
          summary: entry.summary,
          timestamp: nowTimeLabel(),
          online: entry.online,
        })),
        ...prev,
      ]);

      setRobots((prev) =>
        prev.map((r) =>
          accepted.some((item) => item.robot.id === r.id)
            ? { ...r, stoppedAt: nowTimeLabel() }
            : r,
        ),
      );
      invalidateAfterStop();
      void fetchFleet(false);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      showToastError(getUserErrorMessage(err, 'Fleet emergency stop failed.'));
    } finally {
      if (mountedRef.current) setIsRecallingAll(false);
    }
  };

  return (
    <View style={styles.container}>
      <SubScreenHeader
        label="Safety & Fleet Controls"
        title="Fleet Emergency Stop"
        onBack={() => {
          if (isRecallingAll || anyRobotStopping) return;
          goBack();
        }}
        rightAction={
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              void fetchFleet();
            }}
            style={({ pressed }) => [styles.refreshBtn, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel="Refresh fleet list"
          >
            <RefreshCw size={18} color={colors.textPrimary} />
          </Pressable>
        }
      />

      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: Math.max(insets.bottom, 20) + 28 },
        ]}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={isPullRefreshing}
            onRefresh={() => {
              triggerHaptic('tap');
              setIsPullRefreshing(true);
              void fetchFleet(false).finally(() => {
                if (mountedRef.current) setIsPullRefreshing(false);
              });
            }}
            tintColor={colors.textPrimary}
            colors={[colors.textPrimary]}
          />
        }
      >
        {/* Global Software Emergency Stop Banner */}
        <View style={styles.emergencyCard}>
          <View style={styles.emergencyTopRow}>
            <AlertOctagon size={20} color={colors.dangerText} strokeWidth={2.2} style={{ marginTop: 2 }} />
            <View style={styles.emergencyTextWrap}>
              <Text variant="headline" style={styles.emergencyTitle}>
                Software Emergency Stop
              </Text>
              <Text variant="caption" style={styles.emergencySubtitle}>
                Pauses running jobs, holds robot motion, and clears open commands. Does not replace the physical E-stop button on the robot.
              </Text>
            </View>
          </View>

          <Button
            title={isRecallingAll ? 'Stopping All Robots...' : 'Emergency Stop All Robots'}
            variant="danger"
            size="lg"
            fullWidth
            loading={isRecallingAll}
            disabled={isRecallingAll || anyRobotStopping || mergedRobots.length === 0}
            icon={ShieldAlert}
            onPress={() => {
              if (Platform.OS === 'web') {
                if (window.confirm(t('Trigger software emergency stop for ALL robots in scope? Running jobs will be paused.'))) {
                  void handleStopAllRobots();
                }
              } else {
                Alert.alert(
                  t('Emergency Stop All Robots'),
                  t('This pauses running jobs, stops online robots, and clears open commands. Does not replace a physical E-stop. Continue?'),
                  [
                    { text: t('Cancel'), style: 'cancel' },
                    { text: t('Stop All Robots'), style: 'destructive', onPress: () => { void handleStopAllRobots(); } },
                  ],
                );
              }
            }}
          />
        </View>

        {/* Live Fleet Section */}
        <View style={styles.sectionHeaderRow}>
          <View style={styles.sectionTitleGroup}>
            <Radio size={16} color={colors.primaryText} />
            <Text variant="title" color={colors.textPrimary} style={styles.sectionTitle}>
              {t('Monitored AMR Fleet ({count})', { count: mergedRobots.length })}
            </Text>
          </View>

          <View style={styles.connIndicator}>
            <View style={[styles.pulseDot, isConnected ? styles.pulseDotOnline : styles.pulseDotOffline]} />
            <Text variant="caption" color={isConnected ? colors.successText : colors.textSecondary}>
              {isConnected ? 'Live' : 'Polling'}
            </Text>
          </View>
        </View>

        {isLoading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator size="small" color={colors.primary} />
            <Text variant="caption" color={colors.textSecondary} style={styles.loadingText}>
              Connecting to Fleet Management Service...
            </Text>
          </View>
        ) : loadError && mergedRobots.length === 0 ? (
          <EmptyState
            icon={AlertTriangle}
            tone="danger"
            title="Could Not Load Fleet"
            message={loadError}
            actionTitle="Retry"
            onAction={() => {
              void fetchFleet(true);
            }}
          />
        ) : mergedRobots.length === 0 ? (
          <EmptyState
            icon={Radio}
            tone="neutral"
            title="No Robots In Scope"
            message="No robots are currently assigned to your scope."
            actionTitle="Refresh"
            onAction={() => {
              void fetchFleet(true);
            }}
          />
        ) : (
          <View style={styles.robotList}>
            {loadError ? (
              <View style={styles.emergencyCard}>
                <Text variant="caption" color={colors.dangerText}>
                  {loadError}
                </Text>
              </View>
            ) : null}
            {mergedRobots.map((robot) => {
              const isStoppingThis = recallingMap[robot.id] || false;
              const isOnline = robot.isOnline;
              const showSubtitle = Boolean(robot.name && robot.name.trim() && robot.name.trim() !== robot.code);
              const navLabel = robot.navigationStatus
                ? t(humanizeProblemCode(robot.navigationStatus))
                : t('Standby');

              return (
                <View key={robot.id} style={styles.robotCard}>
                  {/* Robot Header */}
                  <View style={styles.robotHeader}>
                    <View style={styles.robotNameGroup}>
                      <Text style={styles.robotCode}>{robot.code}</Text>
                      {showSubtitle ? (
                        <Text variant="caption" color={colors.textSecondary} style={styles.robotName} numberOfLines={1}>
                          {robot.name}
                        </Text>
                      ) : null}
                    </View>

                    <View style={styles.statusGroup}>
                      <View style={[styles.onlineTag, isOnline ? styles.onlineTagActive : styles.onlineTagInactive]}>
                        {isOnline ? (
                          <Wifi size={12} color={colors.successText} />
                        ) : (
                          <WifiOff size={12} color={colors.dangerText} />
                        )}
                        <Text style={[styles.onlineTagText, isOnline ? styles.onlineTextActive : styles.onlineTextInactive]}>
                          {isOnline ? 'Online' : 'Offline'}
                        </Text>
                      </View>
                      <StatusPill
                        status={robot.status}
                        label={robot.stoppedAt ? 'Stop Sent' : undefined}
                        tone={robot.stoppedAt ? 'warning' : undefined}
                        size="sm"
                        dot
                      />
                    </View>
                  </View>

                  {/* Telemetry Metrics Grid */}
                  <View style={styles.telemetryGrid}>
                    <View style={styles.telemetryCell}>
                      <View style={styles.metricLabelRow}>
                        <Battery size={13} color={colors.textSecondary} />
                        <Text variant="caption" color={colors.textSecondary}>Battery</Text>
                      </View>
                      <Text style={[styles.metricValue, robot.batteryPercent !== null && robot.batteryPercent < 20 && styles.batteryLow]}>
                        {formatBattery(robot.batteryPercent)}
                      </Text>
                    </View>

                    <View style={styles.telemetryCell}>
                      <View style={styles.metricLabelRow}>
                        <Compass size={13} color={colors.textSecondary} />
                        <Text variant="caption" color={colors.textSecondary} numberOfLines={1}>Pose (X, Y)</Text>
                      </View>
                      <Text style={styles.metricValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
                        {Number.isFinite(robot.poseX) && Number.isFinite(robot.poseY)
                          ? `${robot.poseX.toFixed(1)}m, ${robot.poseY.toFixed(1)}m`
                          : '—'}
                      </Text>
                    </View>

                    <View style={styles.telemetryCell}>
                      <View style={styles.metricLabelRow}>
                        <Radio size={13} color={colors.textSecondary} />
                        <Text variant="caption" color={colors.textSecondary}>Navigation</Text>
                      </View>
                      <Text style={styles.metricValue} numberOfLines={1}>
                        {navLabel}
                      </Text>
                    </View>
                  </View>

                  {/* Active Command Tag if running */}
                  {robot.currentCommandId ? (
                    <View style={styles.commandBanner}>
                      <Text variant="caption" color={colors.textSecondary}>
                        {t('Active command in flight')}
                      </Text>
                    </View>
                  ) : null}

                  {/* Individual Emergency Action */}
                  <View style={styles.robotActionRow}>
                    <Button
                      title={
                        isStoppingThis
                          ? 'Stopping...'
                          : isOnline
                            ? t('Emergency Stop · {code}', { code: robot.code })
                            : t('Pause & Clear Commands · {code}', { code: robot.code })
                      }
                      variant="outline"
                      size="md"
                      fullWidth
                      loading={isStoppingThis}
                      disabled={isStoppingThis || isRecallingAll}
                      icon={AlertTriangle}
                      onPress={() => confirmStopSingle(robot)}
                      style={styles.singleRecallBtn}
                      textStyle={styles.singleRecallBtnText}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        )}

        {/* Audit Log Section */}
        {auditLog.length > 0 ? (
          <View style={styles.auditSection}>
            <View style={styles.auditHeader}>
              <History size={16} color={colors.textSecondary} />
              <Text variant="title" color={colors.textPrimary} style={styles.auditTitle}>
                Emergency Stop Log
              </Text>
            </View>

            <View style={styles.auditCard}>
              {auditLog.map((log, idx) => (
                <View
                  key={log.id}
                  style={[
                    styles.auditRow,
                    idx < auditLog.length - 1 && styles.auditRowBorder,
                  ]}
                >
                  <View style={styles.auditRowTop}>
                    <Text style={styles.auditRobotCode}>{log.robotCode}</Text>
                    <View style={styles.auditStatusBadge}>
                      <CheckCircle2 size={12} color={log.online ? colors.success : colors.warning} />
                      <Text style={[styles.auditStatusText, !log.online && { color: colors.warningText }]}>
                        {log.online ? t('Stop Sent') : t('Offline · Jobs Paused')}
                      </Text>
                    </View>
                  </View>
                  <Text variant="caption" color={colors.textSecondary} style={styles.auditReason}>
                    {log.summary}
                  </Text>
                  <Text variant="caption" color={colors.textMuted} style={styles.auditTime}>
                    {log.timestamp}
                  </Text>
                </View>
              ))}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 40,
    gap: 16,
  },
  refreshBtn: {
    width: 44,
    height: 44,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.7,
  },
  /* Emergency Card */
  emergencyCard: {
    backgroundColor: colors.dangerBg,
    borderRadius: radii.lg,
    padding: 16,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  emergencyTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    marginBottom: 14,
  },
  emergencyTextWrap: {
    flex: 1,
    gap: 4,
  },
  emergencyTitle: {
    color: colors.dangerText,
    fontWeight: '700',
    fontSize: 16,
    letterSpacing: -0.2,
  },
  emergencySubtitle: {
    color: colors.textSecondary,
    lineHeight: 18,
    fontSize: 13,
  },
  /* Section Header */
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  sectionTitleGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sectionTitle: {
    fontWeight: '800',
    fontSize: 15,
  },
  connIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pulseDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  pulseDotOnline: {
    backgroundColor: colors.success,
  },
  pulseDotOffline: {
    backgroundColor: colors.warning,
  },
  /* Loading Box */
  loadingBox: {
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  loadingText: {
    fontSize: 12,
  },
  /* Robot Card */
  robotList: {
    gap: 14,
  },
  robotCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    ...(isDark ? {} : shadows.sm),
  },
  robotHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  robotNameGroup: {
    gap: 2,
    flexShrink: 1,
    minWidth: 0,
  },
  robotCode: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
    fontFamily: typography.fontMono,
  },
  robotName: {
    fontSize: 12,
  },
  statusGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  onlineTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radii.pill,
    borderWidth: 1,
  },
  onlineTagActive: {
    backgroundColor: colors.successBg,
    borderColor: colors.successBorder,
  },
  onlineTagInactive: {
    backgroundColor: colors.dangerBg,
    borderColor: colors.dangerBorder,
  },
  onlineTagText: {
    fontSize: 12,
    fontWeight: '600',
  },
  onlineTextActive: {
    color: colors.successText,
  },
  onlineTextInactive: {
    color: colors.dangerText,
  },
  /* Telemetry Grid */
  telemetryGrid: {
    flexDirection: 'row',
    backgroundColor: colors.surfaceSubtle,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    padding: 10,
    gap: 8,
    marginBottom: 12,
  },
  telemetryCell: {
    flex: 1,
    gap: 3,
  },
  metricLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  metricValue: {
    fontSize: 12,
    fontWeight: '800',
    fontFamily: typography.fontMono,
    color: colors.textPrimary,
  },
  batteryLow: {
    color: colors.dangerText,
  },
  commandBanner: {
    backgroundColor: colors.surfaceSubtle,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
  },
  commandIdText: {
    fontFamily: typography.fontMono,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  robotActionRow: {
    flexDirection: 'row',
    gap: 8,
  },
  singleRecallBtn: {
    flex: 1,
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerBg,
  },
  singleRecallBtnText: {
    color: colors.dangerText,
  },
  /* Audit Log */
  auditSection: {
    marginTop: 8,
    gap: 10,
  },
  auditHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  auditTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  auditCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 4,
    ...(isDark ? {} : shadows.sm),
  },
  auditRow: {
    paddingVertical: 10,
    gap: 3,
  },
  auditRowBorder: {
    borderBottomWidth: 1,
    borderBottomColor: colors.rowSeparator,
  },
  auditRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  auditRobotCode: {
    fontSize: 13,
    fontWeight: '700',
    fontFamily: typography.fontMono,
    color: colors.textPrimary,
  },
  auditStatusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  auditStatusText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.successText,
  },
  auditReason: {
    fontSize: 12,
  },
  auditTime: {
    fontSize: 12,
    marginTop: 2,
  },
});
