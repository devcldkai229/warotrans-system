import { AlertTriangle, Camera, KeyRound, LogOut, Monitor, Moon, SlidersHorizontal, Sun } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  View,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { toast } from '../../shared/context/ToastContext';
import { Language, LANGUAGES, useLanguage } from '../../shared/i18n/LanguageContext';
import { EASE_OUT, SPRING_SNAP, useReducedMotionPreference } from '../../shared/motion';
import { useCameraAccess } from '../../shared/permissions/useCameraAccess';
import { ThemeColors } from '../../shared/theme/colors';
import { useTopInset } from '../../shared/theme/layout';
import { ThemeShadows } from '../../shared/theme/shadows';
import { ThemeMode, useTheme, useThemedStyles } from '../../shared/theme/ThemeContext';
import { Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';

export interface AccountSheetProps {
  visible: boolean;
  onClose: () => void;
  operatorName: string;
  operatorUsername?: string;
  operatorRole: string;
  /** Avatar initials, computed by the caller from the operator name. */
  initials: string;
  /** Omitted when the shell is embedded somewhere that owns sign-out itself. */
  onLogout?: () => void;
  /** Opens the warehouse hazard report screen. */
  onReportHazard?: () => void;
  /** Opens the voluntary Change Password screen. */
  onChangePassword?: () => void;
  /** Provided when the account holds `robot.manual.drive`. */
  onOpenManualDrive?: () => void;
}

const THEME_OPTIONS: ReadonlyArray<{
  mode: ThemeMode;
  label: string;
  icon: LucideIcon;
}> = [
  { mode: 'system', label: 'Auto', icon: Monitor },
  { mode: 'light', label: 'Light', icon: Sun },
  { mode: 'dark', label: 'Dark', icon: Moon },
];

const SEGMENT_TRACK_PAD = 2;
const SEGMENT_TRACK_GAP = 2;

function SlidingSegmentTrack({
  count,
  activeIndex,
  reducedMotion,
  styles,
  children,
}: {
  count: number;
  activeIndex: number;
  reducedMotion: boolean;
  styles: ReturnType<typeof createStyles>;
  children: React.ReactNode;
}) {
  const [trackWidth, setTrackWidth] = useState(0);
  const thumbX = useSharedValue(0);
  const initializedRef = useRef(false);

  const innerWidth = Math.max(0, trackWidth - SEGMENT_TRACK_PAD * 2);
  const itemWidth = count > 0 ? (innerWidth - SEGMENT_TRACK_GAP * (count - 1)) / count : 0;

  useEffect(() => {
    if (itemWidth <= 0 || activeIndex < 0) return;
    const targetX = activeIndex * (itemWidth + SEGMENT_TRACK_GAP);
    if (!initializedRef.current || reducedMotion) {
      cancelAnimation(thumbX);
      thumbX.value = targetX;
      initializedRef.current = true;
    } else {
      thumbX.value = withSpring(targetX, SPRING_SNAP);
    }
  }, [activeIndex, itemWidth, reducedMotion, thumbX]);

  const thumbStyle = useAnimatedStyle(
    () => ({
      transform: [{ translateX: thumbX.value }],
    }),
    Platform.OS === 'web' ? [thumbX] : undefined,
  );

  return (
    <View
      style={styles.segmentedTrack}
      accessibilityRole="radiogroup"
      onLayout={(e) => {
        const w = e.nativeEvent.layout.width;
        if (w > 0 && Math.abs(w - trackWidth) > 0.5) {
          setTrackWidth(w);
        }
      }}
    >
      {itemWidth > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[styles.segmentThumb, { width: itemWidth }, thumbStyle]}
        />
      ) : null}
      {children}
    </View>
  );
}

/**
 * Anchored Apple-style Account Popover Menu.
 *
 * Floats right beneath the top-right avatar trigger with translucent material,
 * neutral inset segmented controls, and full-bleed hairline menu action rows.
 */
export function AccountSheet({
  visible,
  onClose,
  operatorName,
  operatorUsername,
  operatorRole,
  initials,
  onLogout,
  onReportHazard,
  onChangePassword,
  onOpenManualDrive,
}: AccountSheetProps) {
  const topInset = useTopInset();
  const { mode, setMode, colors, isDark } = useTheme();
  const { language, setLanguage, t } = useLanguage();
  const styles = useThemedStyles(createStyles);
  const camera = useCameraAccess(visible && Platform.OS !== 'web');

  const reducedMotion = useReducedMotionPreference();
  const [rendered, setRendered] = useState(visible);
  const renderedRef = useRef(rendered);
  renderedRef.current = rendered;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const progress = useSharedValue(visible ? 1 : 0);

  const finishClose = useCallback(() => {
    if (!visibleRef.current) {
      renderedRef.current = false;
      setRendered(false);
    }
  }, []);

  useEffect(() => {
    cancelAnimation(progress);
    if (visible) {
      renderedRef.current = true;
      setRendered(true);
      progress.value = reducedMotion
        ? withTiming(1, { duration: 110, easing: EASE_OUT })
        : withSpring(1, SPRING_SNAP);
    } else if (renderedRef.current) {
      progress.value = withTiming(
        0,
        {
          duration: reducedMotion ? 90 : 120,
          easing: EASE_OUT,
        },
        (finished) => {
          if (finished) {
            scheduleOnRN(finishClose);
          }
        },
      );
    }
  }, [visible, reducedMotion, progress, finishClose]);

  const handleSignOut = () => {
    triggerHaptic('warning');
    onClose();
    onLogout?.();
    toast.info(t('Signed out of the shift console.'));
  };

  const handleThemeSelect = (nextMode: ThemeMode) => {
    triggerHaptic('tap');
    setMode(nextMode);
  };

  const handleLanguageSelect = (nextLanguage: Language) => {
    triggerHaptic('tap');
    setLanguage(nextLanguage);
  };

  const handleCameraToggle = () => {
    triggerHaptic('tap');
    void camera.toggle().catch(() => toast.warning(t("Open the phone's settings to change the camera permission.")));
  };

  const roleText = t(operatorRole.toUpperCase());
  const destructiveColor = isDark ? '#ff453a' : '#dc2626';
  const webGlassStyle: ViewStyle | null =
    Platform.OS === 'web'
      ? ({
          backdropFilter: 'blur(28px) saturate(190%)',
          WebkitBackdropFilter: 'blur(28px) saturate(190%)',
        } as unknown as ViewStyle)
      : null;

  const backdropAnimatedStyle = useAnimatedStyle(
    () => ({ opacity: progress.value }),
    Platform.OS === 'web' ? [progress] : undefined,
  );

  const popoverMotionStyle = useAnimatedStyle(
    () => {
      if (reducedMotion) {
        return { opacity: progress.value };
      }
      return {
        opacity: progress.value,
        transformOrigin: 'top right',
        transform: [
          { scale: interpolate(progress.value, [0, 1], [0.9, 1]) },
          { translateY: interpolate(progress.value, [0, 1], [-8, 0]) },
        ],
      };
    },
    Platform.OS === 'web' ? [progress, reducedMotion] : undefined,
  );

  const activeThemeIdx = Math.max(
    0,
    THEME_OPTIONS.findIndex((o) => o.mode === mode),
  );
  const activeLangIdx = Math.max(
    0,
    LANGUAGES.findIndex((o) => o.code === language),
  );

  if (!rendered) return null;

  return (
    <Modal
      visible={rendered}
      transparent
      animationType="none"
      onRequestClose={onClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <View style={StyleSheet.absoluteFill} onAccessibilityEscape={onClose}>
        <Animated.View style={[styles.backdrop, backdropAnimatedStyle]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('Close account menu')}
          />
        </Animated.View>

        <Animated.View
          style={[
            styles.dropdownCard,
            webGlassStyle,
            { top: topInset + 54, transformOrigin: '100% 0%' },
            popoverMotionStyle,
          ]}
        >
          {/* Operator Profile Header */}
          <View style={styles.profileRow}>
            <View style={styles.avatar}>
              <Text display="bold" color={isDark ? colors.textPrimary : colors.darkActionText} style={styles.avatarText}>
                {initials}
              </Text>
            </View>
            <View style={styles.profileText}>
              <Text variant="bodyMedium" display="semibold" numberOfLines={1} style={styles.operatorName}>
                {operatorName}
              </Text>
              <Text variant="caption" mono color={colors.textMuted} numberOfLines={1} style={styles.operatorMeta}>
                {operatorUsername ? `@${operatorUsername} · ${roleText}` : roleText}
              </Text>
            </View>
          </View>

          <View style={styles.hairline} />

          {/* Appearance & Language Controls */}
          <View style={styles.controlsSection}>
            <View style={styles.controlGroup}>
              <Text variant="caption" color={colors.textMuted} style={styles.controlLabel}>
                Appearance
              </Text>
              <SlidingSegmentTrack
                count={THEME_OPTIONS.length}
                activeIndex={activeThemeIdx}
                reducedMotion={reducedMotion}
                styles={styles}
              >
                {THEME_OPTIONS.map((option) => {
                  const isSelected = mode === option.mode;
                  const IconCmp = option.icon;
                  return (
                    <Pressable
                      key={option.mode}
                      onPress={() => handleThemeSelect(option.mode)}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: isSelected }}
                      accessibilityLabel={`${t('Appearance')}: ${t(option.label)}`}
                      style={({ pressed }) => [
                        styles.segmentItem,
                        pressed && !isSelected && styles.segmentItemPressed,
                      ]}
                    >
                      <IconCmp
                        size={12}
                        color={isSelected ? colors.textPrimary : colors.textSecondary}
                        strokeWidth={isSelected ? 2.15 : 1.9}
                      />
                      <Text
                        variant="caption"
                        color={isSelected ? colors.textPrimary : colors.textSecondary}
                        style={[
                          styles.segmentText,
                          isSelected && styles.segmentTextActive,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </SlidingSegmentTrack>
            </View>

            <View style={styles.controlGroup}>
              <Text variant="caption" color={colors.textMuted} style={styles.controlLabel}>
                Language
              </Text>
              <SlidingSegmentTrack
                count={LANGUAGES.length}
                activeIndex={activeLangIdx}
                reducedMotion={reducedMotion}
                styles={styles}
              >
                {LANGUAGES.map((option) => {
                  const isSelected = language === option.code;
                  return (
                    <Pressable
                      key={option.code}
                      onPress={() => handleLanguageSelect(option.code)}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: isSelected }}
                      accessibilityLabel={`${t('Language')}: ${option.label}`}
                      style={({ pressed }) => [
                        styles.segmentItem,
                        pressed && !isSelected && styles.segmentItemPressed,
                      ]}
                    >
                      <Text
                        variant="caption"
                        color={isSelected ? colors.textPrimary : colors.textSecondary}
                        style={[
                          styles.segmentText,
                          isSelected && styles.segmentTextActive,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </SlidingSegmentTrack>
            </View>
          </View>

          {Platform.OS !== 'web' ? (
            <>
              <View style={styles.hairline} />
              <Pressable
                onPress={handleCameraToggle}
                accessibilityRole="switch"
                accessibilityState={{ checked: camera.allowed }}
                accessibilityLabel={t('Allow Camera')}
                style={({ pressed }) => [styles.menuRow, styles.cameraRow, pressed && styles.menuRowPressed]}
              >
                <View style={[styles.menuIconWell, { backgroundColor: colors.surfaceSubtle, borderColor: colors.border }]}>
                  <Camera size={14} color={colors.textPrimary} strokeWidth={2} />
                </View>
                <View style={styles.cameraText}>
                  <Text variant="bodyMedium" color="textPrimary" style={styles.cameraLabel}>
                    Camera
                  </Text>
                  <Text variant="caption" color={colors.textMuted} style={styles.operatorMeta}>
                    {camera.allowed ? 'Allowed: scan codes and take photos' : 'Off: turn on to scan and take photos'}
                  </Text>
                </View>
                <View pointerEvents="none">
                  <Switch
                    value={camera.allowed}
                    trackColor={{ false: colors.borderStrong, true: colors.primary }}
                    thumbColor="#ffffff"
                  />
                </View>
              </Pressable>
            </>
          ) : null}

          {/* Action Menu Rows */}
          {(onReportHazard || onOpenManualDrive || onChangePassword || onLogout) ? <View style={styles.hairline} /> : null}

          {onReportHazard ? (
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                onClose();
                onReportHazard();
              }}
              accessibilityRole="button"
              accessibilityLabel={t('Report Hazard')}
              style={({ pressed }) => [styles.menuRow, pressed && styles.menuRowPressed]}
            >
              <View style={[styles.menuIconWell, { backgroundColor: colors.warningBg, borderColor: colors.warningBorder }]}>
                <AlertTriangle size={14} color={colors.warningText} strokeWidth={2.1} />
              </View>
              <Text variant="bodyMedium" color="textPrimary" style={styles.menuRowLabel}>
                Report Hazard
              </Text>
            </Pressable>
          ) : null}

          {onReportHazard && (onOpenManualDrive || onChangePassword || onLogout) ? <View style={styles.hairline} /> : null}

          {onOpenManualDrive ? (
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                onClose();
                onOpenManualDrive();
              }}
              accessibilityRole="button"
              accessibilityLabel={t('Manual Drive')}
              style={({ pressed }) => [styles.menuRow, pressed && styles.menuRowPressed]}
            >
              <View style={[styles.menuIconWell, { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder }]}>
                <SlidersHorizontal size={14} color={colors.primaryText} strokeWidth={2.1} />
              </View>
              <Text variant="bodyMedium" color="textPrimary" style={styles.menuRowLabel}>
                Manual Drive
              </Text>
            </Pressable>
          ) : null}

          {onOpenManualDrive && (onChangePassword || onLogout) ? <View style={styles.hairline} /> : null}

          {onChangePassword ? (
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                onClose();
                onChangePassword();
              }}
              accessibilityRole="button"
              accessibilityLabel={t('Change Password')}
              style={({ pressed }) => [styles.menuRow, pressed && styles.menuRowPressed]}
            >
              <View style={[styles.menuIconWell, { backgroundColor: colors.surfaceSubtle, borderColor: colors.border }]}>
                <KeyRound size={14} color={colors.textPrimary} strokeWidth={2} />
              </View>
              <Text variant="bodyMedium" color="textPrimary" style={styles.menuRowLabel}>
                Change Password
              </Text>
            </Pressable>
          ) : null}

          {onChangePassword && onLogout ? <View style={styles.hairline} /> : null}

          {onLogout ? (
            <Pressable
              onPress={handleSignOut}
              accessibilityRole="button"
              accessibilityLabel={t('Sign out of shift')}
              style={({ pressed }) => [styles.menuRow, pressed && styles.menuRowDestructivePressed]}
            >
              <View style={[styles.menuIconWell, { backgroundColor: colors.dangerBg, borderColor: colors.dangerBorder }]}>
                <LogOut size={14} color={destructiveColor} strokeWidth={2.1} />
              </View>
              <Text variant="bodyMedium" color={destructiveColor} style={styles.menuRowLabel}>
                Sign Out
              </Text>
            </Pressable>
          ) : null}
        </Animated.View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    backdrop: {
      ...StyleSheet.absoluteFill,
      backgroundColor: isDark ? 'rgba(0, 0, 0, 0.28)' : 'rgba(0, 0, 0, 0.06)',
    },
    dropdownCard: {
      position: 'absolute',
      right: 16,
      width: 268,
      maxWidth: '90%',
      backgroundColor:
        Platform.OS === 'web'
          ? isDark
            ? 'rgba(21, 23, 28, 0.94)'
            : 'rgba(255, 255, 255, 0.94)'
          : colors.surface,
      borderRadius: 16,
      borderCurve: 'continuous',
      overflow: 'hidden',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.08)',
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 14 },
      shadowOpacity: isDark ? 0.48 : 0.14,
      shadowRadius: 32,
      elevation: 14,
    },
    hairline: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
    },
    profileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    avatar: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: isDark ? colors.surfaceMuted : colors.darkAction,
      borderWidth: 1,
      borderColor: isDark ? colors.borderStrong : colors.darkActionBorder,
    },
    avatarText: {
      fontSize: 12,
      letterSpacing: 0.3,
    },
    profileText: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    operatorName: {
      fontSize: 15,
      lineHeight: 19,
      letterSpacing: -0.3,
    },
    operatorMeta: {
      fontSize: 11,
      lineHeight: 14,
    },
    controlsSection: {
      paddingHorizontal: 14,
      paddingVertical: 12,
      gap: 11,
    },
    controlGroup: {
      gap: 6,
    },
    controlLabel: {
      fontSize: 10.5,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
      paddingHorizontal: 2,
    },
    segmentedTrack: {
      position: 'relative',
      flexDirection: 'row',
      backgroundColor: isDark ? 'rgba(118, 118, 128, 0.24)' : 'rgba(118, 118, 128, 0.11)',
      borderRadius: 9,
      borderCurve: 'continuous',
      padding: SEGMENT_TRACK_PAD,
      gap: SEGMENT_TRACK_GAP,
    },
    segmentThumb: {
      position: 'absolute',
      top: SEGMENT_TRACK_PAD,
      bottom: SEGMENT_TRACK_PAD,
      left: SEGMENT_TRACK_PAD,
      borderRadius: 7,
      borderCurve: 'continuous',
      backgroundColor: isDark ? '#3a3b40' : '#ffffff',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.04)',
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: isDark ? 0.28 : 0.08,
      shadowRadius: 3,
      elevation: 1,
      zIndex: 0,
    },
    segmentItem: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      minHeight: 36,
      paddingHorizontal: 4,
      borderRadius: 7,
      borderCurve: 'continuous',
      zIndex: 1,
    },
    segmentItemPressed: {
      opacity: 0.65,
      transform: [{ scale: 0.97 }],
    },
    segmentText: {
      fontWeight: '500',
      fontSize: 12,
    },
    segmentTextActive: {
      fontWeight: '600',
    },
    menuRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 46,
      paddingHorizontal: 14,
    },
    menuIconWell: {
      width: 28,
      height: 28,
      borderRadius: 8,
      borderWidth: StyleSheet.hairlineWidth,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    menuRowPressed: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
    },
    menuRowDestructivePressed: {
      backgroundColor: isDark ? 'rgba(255, 69, 58, 0.14)' : 'rgba(220, 38, 38, 0.08)',
    },
    cameraRow: {
      paddingVertical: 8,
    },
    cameraText: {
      flex: 1,
      minWidth: 0,
    },
    cameraLabel: {
      fontSize: 14,
      lineHeight: 19,
      fontWeight: '500',
    },
    menuRowLabel: {
      flex: 1,
      fontSize: 14,
      lineHeight: 19,
      fontWeight: '500',
    },
  });
