import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import {
  ArrowUpRight,
  Bot,
  ChevronLeft,
  Focus,
  Navigation,
  SlidersHorizontal,
  X,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../../features/auth/authContext';
import type { MapVersionDetailDto } from '../api/navigationApi';
import { t } from '../i18n';
import {
  EASE_OUT,
  SPRING_SHEET,
  TIMING_EXIT,
  useReducedMotionPreference,
} from '../motion';
import { ThemeColors } from '../theme/colors';
import { radii } from '../theme/radii';
import { ThemeShadows } from '../theme/shadows';
import { useThemedStyles } from '../theme/ThemeContext';
import { typography } from '../theme/typography';
import type { RobotResponse } from '../types/contracts';
import { Button, Text } from '../ui';
import { BatteryIndicator } from '../ui/RobotBadges';
import { triggerHaptic } from '../utils/haptics';
import { type MapJobContext } from './mapLabels';
import { ROBOT_COLOR } from './mapStyle';
import { sampleAgeLabel, type MapRobotState } from './mapTelemetry';
import { RobotChargingPanel } from './RobotChargingPanel';
import { robotStatusLabel } from './robotLabels';
import { RobotLocalizePanel } from './RobotLocalizePanel';

const WEB_GLASS_STYLE: ViewStyle | null =
  Platform.OS === 'web'
    ? ({
        backdropFilter: 'blur(24px) saturate(180%)',
        WebkitBackdropFilter: 'blur(24px) saturate(180%)',
      } as unknown as ViewStyle)
    : null;

interface RobotFloatingSheetProps {
  robot: RobotResponse;
  state: MapRobotState;
  map: MapVersionDetailDto;
  jobContext?: MapJobContext;
  /** Replaces the generic Job link with the robot's current Job. */
  jobCard?: React.ReactNode;
  active: boolean;
  following: boolean;
  bottomOffset: number;
  compact?: boolean;
  showBackToLayers: boolean;
  onBackToLayers: () => void;
  onFocus: () => void;
  onClose: () => void;
  onToggleFollow: () => void;
  onManualDrive?: (robotId: string) => void;
  onLocalizeRobot?: (robotId: string, endpointId: string) => Promise<void>;
  onLayoutHeight?: (height: number) => void;
}

/**
 * Non-modal floating robot telemetry & control card rendered directly over the map
 * so operators can pan, switch between robots/stations directly, or dismiss in one gesture.
 */
export function RobotFloatingSheet({
  robot,
  state,
  map,
  jobContext,
  jobCard,
  active,
  following,
  bottomOffset,
  compact = false,
  showBackToLayers,
  onBackToLayers,
  onFocus,
  onClose,
  onToggleFollow,
  onManualDrive,
  onLocalizeRobot,
  onLayoutHeight,
}: RobotFloatingSheetProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const { navigate } = useNavigation();

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const reducedMotion = useReducedMotionPreference();

  const enterY = useSharedValue(reducedMotion ? 0 : 28);
  const enterOpacity = useSharedValue(0);
  const dragY = useSharedValue(0);

  useEffect(() => {
    cancelAnimation(enterY);
    cancelAnimation(enterOpacity);
    cancelAnimation(dragY);
    dragY.value = 0;
    if (reducedMotion) {
      enterY.value = 0;
      enterOpacity.value = withTiming(1, { duration: 110, easing: EASE_OUT });
    } else {
      enterY.value = 28;
      enterOpacity.value = 0;
      enterY.value = withSpring(0, SPRING_SHEET);
      enterOpacity.value = withTiming(1, { duration: 180, easing: EASE_OUT });
    }
  }, [reducedMotion, enterY, enterOpacity, dragY]);

  useEffect(() => () => {
    onLayoutHeight?.(0);
  }, [onLayoutHeight]);

  const handleGestureDismiss = useCallback(() => {
    triggerHaptic('tap');
    onCloseRef.current();
  }, []);

  const dismissGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY(6)
        .onUpdate((event) => {
          if (event.translationY >= 0) {
            dragY.value = event.translationY;
          } else {
            dragY.value = Math.max(-14, event.translationY * 0.16);
          }
        })
        .onEnd((event) => {
          if (event.translationY > 44 || event.velocityY > 520) {
            dragY.value = withTiming(220, TIMING_EXIT);
            enterOpacity.value = withTiming(0, TIMING_EXIT, (finished) => {
              if (finished) {
                scheduleOnRN(handleGestureDismiss);
              }
            });
          } else {
            dragY.value = withSpring(0, SPRING_SHEET);
          }
        })
        .onFinalize((_, success) => {
          if (!success) {
            dragY.value = withSpring(0, SPRING_SHEET);
          }
        }),
    [dragY, enterOpacity, handleGestureDismiss],
  );

  const cardAnimatedStyle = useAnimatedStyle(
    () => ({
      opacity: enterOpacity.value,
      transform: [{ translateY: enterY.value + dragY.value }],
    }),
    Platform.OS === 'web' ? [enterOpacity, enterY, dragY] : undefined,
  );

  const isTechnicalRole = session?.role === 'ADMIN' || session?.role === 'TECHNICIAN';
  const statusAccent = ROBOT_COLOR[robot.status] ?? colors.textMuted;
  const wellTone = !robot.isOnline
    ? { bg: colors.surfaceMuted, border: colors.border, icon: colors.textMuted }
    : robot.status === 'EXECUTING'
      ? { bg: colors.primaryLight, border: colors.primaryBorder, icon: colors.primaryText }
      : robot.status === 'CHARGING'
        ? { bg: colors.warningBg, border: colors.warningBorder, icon: colors.warningText }
        : robot.status === 'ERROR'
          ? { bg: colors.dangerBg, border: colors.dangerBorder, icon: colors.dangerText }
          : { bg: colors.successBg, border: colors.successBorder, icon: colors.successText };

  const subtitleText = !robot.isOnline
    ? t('Offline')
    : state.lastReported
      ? sampleAgeLabel(state.ageSeconds)
      : `${t('Online')} · ${t('Live')}`;

  const hasAssignedJob = Boolean(
    jobContext?.jobId
    && (jobContext.robotId === robot.id || jobContext.robotCode === robot.code),
  );
  const hasSpeed = robot.isOnline && Number.isFinite(Number(robot.linearVelocity));

  return (
    <Animated.View
      onLayout={event => onLayoutHeight?.(event.nativeEvent.layout.height)}
      style={[
        styles.card,
        compact && styles.cardCompact,
        WEB_GLASS_STYLE,
        { bottom: bottomOffset },
        cardAnimatedStyle,
      ]}
      accessibilityLabel={t('Robot Telemetry')}
    >
      <GestureDetector gesture={dismissGesture}>
        <View style={styles.dragHandleGroup}>
          {/* Grabber */}
          <View style={styles.grabberHit}>
            <View style={styles.grabber} />
          </View>

          {/* Header (no hard bottom divider) */}
          <View style={styles.header}>
        {showBackToLayers ? (
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onBackToLayers();
            }}
            accessibilityRole="button"
            accessibilityLabel={t('Back to layers')}
            hitSlop={5}
            style={({ pressed }) => [styles.circleBtn, pressed && styles.btnPressed]}
          >
            <ChevronLeft size={17} color={colors.textPrimary} />
          </Pressable>
        ) : null}

        <View
          style={[
            styles.iconWell,
            { backgroundColor: wellTone.bg, borderColor: wellTone.border },
          ]}
        >
          <Bot size={18} color={wellTone.icon} />
        </View>

        <View style={styles.titleGroup}>
          <Text variant="title" display="bold" numberOfLines={1} style={styles.title}>
            {robot.code}
          </Text>
          <View style={styles.subtitleRow}>
            <View
              style={[
                styles.liveDot,
                { backgroundColor: robot.isOnline ? colors.success : colors.textMuted },
              ]}
            />
            <Text variant="caption" color="textSecondary" numberOfLines={1}>
              {subtitleText}
            </Text>
          </View>
        </View>

        <View style={styles.headerActions}>
          <Pressable
            onPress={() => {
              if (!state.showPose) return;
              triggerHaptic('tap');
              onFocus();
            }}
            disabled={!state.showPose}
            accessibilityRole="button"
            accessibilityLabel={t('Focus on map')}
            hitSlop={5}
            style={({ pressed }) => [
              styles.circleBtn,
              !state.showPose && styles.btnDisabled,
              pressed && state.showPose && styles.btnPressed,
            ]}
          >
            <Focus size={16} color={colors.textPrimary} />
          </Pressable>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onClose();
            }}
            hitSlop={5}
            accessibilityRole="button"
            accessibilityLabel={t('Close robot details')}
            style={({ pressed }) => [styles.circleBtn, pressed && styles.btnPressed]}
          >
            <X size={16} color={colors.foregroundStrong} />
          </Pressable>
          </View>
        </View>
        </View>
      </GestureDetector>

      <ScrollView
        style={styles.bodyScroll}
        contentContainerStyle={styles.bodyContent}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled
      >
        {/* Active Job Pill */}
        {jobCard ?? (hasAssignedJob ? (
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onClose();
              navigate('job_detail', { jobId: jobContext!.jobId! });
            }}
            accessibilityRole="button"
            accessibilityLabel={t('Assigned to active job')}
            style={({ pressed }) => [styles.jobPill, pressed && styles.btnPressed]}
          >
            <View style={[styles.dot, { backgroundColor: colors.primary }]} />
            <Text variant="caption" fontWeight="600" color="primaryText" numberOfLines={1} style={styles.jobPillText}>
              {t('Assigned to active job')}
              {jobContext?.status ? ` · ${t(jobContext.status)}` : ''}
            </Text>
            <ArrowUpRight size={14} color={colors.primaryText} />
          </Pressable>
        ) : null)}

        {/* Compact Telemetry Inset Card */}
        <View style={styles.statsCard}>
          <View style={styles.statCell}>
            <Text variant="caption" color="textMuted" style={styles.statLabel}>
              Battery
            </Text>
            <BatteryIndicator
              percent={robot.batteryPercent}
              charging={robot.status === 'CHARGING'}
              size="lg"
              bar
            />
          </View>

          <View style={styles.statDivider} />

          <View style={styles.statCell}>
            <Text variant="caption" color="textMuted" style={styles.statLabel}>
              Status
            </Text>
            <View style={styles.statusRow}>
              <View style={[styles.dot, { backgroundColor: statusAccent }]} />
              <Text variant="bodyMedium" fontWeight="600" numberOfLines={1} style={styles.statValue}>
                {t(robotStatusLabel(robot.status))}
              </Text>
            </View>
          </View>

          {hasSpeed ? (
            <>
              <View style={styles.statDivider} />
              <View style={styles.statCell}>
                <Text variant="caption" color="textMuted" style={styles.statLabel}>
                  Speed
                </Text>
                <View style={styles.speedRow}>
                  <Text display="bold" color="textPrimary" numberOfLines={1} style={styles.speedNum}>
                    {Math.abs(Number(robot.linearVelocity)).toFixed(2)}
                  </Text>
                  <Text mono color="textMuted" style={styles.speedUnit}>
                    m/s
                  </Text>
                </View>
              </View>
            </>
          ) : null}
        </View>

        {/* Primary CTA Row */}
        <View style={styles.ctaRow}>
          <Button
            title={following ? 'Stop Following' : 'Follow Robot'}
            variant={following ? 'secondary' : 'primary'}
            size="sm"
            icon={Navigation}
            fullWidth={!onManualDrive}
            disabled={!following && (!state.canFollow || !active)}
            style={onManualDrive ? styles.ctaFlex : styles.ctaButton}
            onPress={() => {
              triggerHaptic('success');
              onToggleFollow();
            }}
          />
          {onManualDrive ? (
            <Button
              title="Manual Drive"
              variant="secondary"
              size="sm"
              icon={SlidersHorizontal}
              style={[styles.ctaFlex, styles.ctaButton]}
              onPress={() => {
                triggerHaptic('tap');
                onClose();
                onManualDrive(robot.id);
              }}
            />
          ) : null}
        </View>

        {/* Admin / Technician Operational Controls */}
        <RobotChargingPanel
          key={`charge-${robot.id}`}
          robotId={robot.id}
          robotCode={robot.code}
          status={robot.status}
          batteryPercent={robot.batteryPercent}
          chargingSince={robot.chargingSince}
          chargeFullAt={robot.chargeFullAt}
          onChanged={() => {
            void queryClient.invalidateQueries({ queryKey: ['map-fleet'] });
            void queryClient.invalidateQueries({ queryKey: ['job-robot', robot.id] });
          }}
        />

        {onLocalizeRobot ? (
          <RobotLocalizePanel
            key={robot.id}
            robotCode={robot.code}
            isOnline={robot.isOnline}
            localizationStatus={robot.localizationStatus}
            lastTelemetryAt={robot.lastTelemetryAt}
            mapVersionId={map.id}
            endpoints={map.endpoints}
            onLocalize={epId => onLocalizeRobot(robot.id, epId)}
          />
        ) : null}

        {/* Technical Coords Footer (Admin / Technician only) */}
        {isTechnicalRole && state.showPose ? (
          <Text variant="caption" mono color="textMuted" style={styles.techCoords}>
            {`X ${robot.poseX.toFixed(2)} m · Y ${robot.poseY.toFixed(2)} m · Yaw ${((robot.poseYaw * 180) / Math.PI).toFixed(1)}°${robot.localizationStatus ? ` · ${robot.localizationStatus}` : ''}`}
          </Text>
        ) : null}
      </ScrollView>
    </Animated.View>
  );
}

const createStyles = (colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    card: {
      position: 'absolute',
      left: 14,
      right: 14,
      maxWidth: 540,
      maxHeight: '68%',
      alignSelf: 'center',
      zIndex: 35,
      borderRadius: 22,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.08)',
      backgroundColor:
        Platform.OS === 'web'
          ? isDark
            ? 'rgba(21, 23, 28, 0.92)'
            : 'rgba(255, 255, 255, 0.94)'
          : colors.surface,
      paddingHorizontal: 16,
      paddingTop: 6,
      paddingBottom: 14,
      gap: 8,
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: isDark ? 0.45 : 0.14,
      shadowRadius: 24,
      elevation: 14,
    },
    cardCompact: {
      left: 10,
      right: 10,
      paddingHorizontal: 14,
      paddingBottom: 12,
      borderRadius: 20,
    },
    dragHandleGroup: {
      gap: 8,
    },
    grabberHit: {
      alignItems: 'center',
      paddingTop: 2,
      paddingBottom: 2,
    },
    grabber: {
      width: 34,
      height: 4,
      borderRadius: 2,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(18, 19, 23, 0.18)',
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    iconWell: {
      width: 36,
      height: 36,
      borderRadius: 11,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    titleGroup: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    subtitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    liveDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      flexShrink: 0,
    },
    title: {
      fontSize: 17.5,
      lineHeight: 22,
      letterSpacing: -0.35,
      fontVariant: ['tabular-nums'],
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 0,
    },
    circleBtn: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(18, 19, 23, 0.055)',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(18, 19, 23, 0.08)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    btnPressed: {
      opacity: 0.65,
    },
    btnDisabled: {
      opacity: 0.4,
    },
    bodyScroll: {
      flexShrink: 1,
    },
    bodyContent: {
      gap: 10,
    },
    jobPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingHorizontal: 11,
      paddingVertical: 7,
      borderRadius: radii.pill,
      backgroundColor: colors.primaryLight,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.primaryBorder,
    },
    jobPillText: {
      flex: 1,
    },
    statsCard: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(18, 19, 23, 0.035)',
      borderRadius: 12,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.07)',
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    statCell: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    statDivider: {
      width: StyleSheet.hairlineWidth,
      height: 28,
      backgroundColor: colors.border,
      marginHorizontal: 10,
    },
    statLabel: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    statValue: {
      fontSize: 13,
      lineHeight: 17,
      flexShrink: 1,
    },
    speedRow: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: 3,
    },
    speedNum: {
      fontSize: 15.5,
      lineHeight: 19,
      letterSpacing: -0.25,
      fontVariant: ['tabular-nums'],
    },
    speedUnit: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '600',
    },
    dot: {
      width: 6.5,
      height: 6.5,
      borderRadius: 3.25,
      flexShrink: 0,
    },
    ctaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    ctaFlex: {
      flex: 1,
    },
    ctaButton: {
      minHeight: 42,
      borderRadius: 12,
    },
    techCoords: {
      fontSize: 11,
      lineHeight: 14,
      letterSpacing: -0.1,
    },
  });
