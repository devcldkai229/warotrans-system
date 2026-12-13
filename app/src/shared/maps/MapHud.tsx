import React, { useEffect } from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Line, Path } from 'react-native-svg';
import { AlertTriangle, BookOpen, Focus, Layers, LocateFixed } from 'lucide-react-native';
import { t } from '../i18n';
import { SPRING_PRESS, useReducedMotionPreference } from '../motion';
import { ThemeColors } from '../theme/colors';
import { ThemeShadows } from '../theme/shadows';
import { typography } from '../theme/typography';
import { useTheme, useThemeColors, useThemedStyles } from '../theme/ThemeContext';
import { SharpMinus, SharpPlus, Text } from '../ui';
import type { MapUpdateMode } from './mapTelemetry';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export function MapControl({
  label,
  children,
  onPress,
  disabled = false,
  selected = false,
  width = 48,
  height = 48,
  style,
}: {
  label: string;
  children: React.ReactNode;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  width?: number;
  height?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const styles = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const pressScale = useSharedValue(1);

  const pressStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: pressScale.value }] }),
    Platform.OS === 'web' ? [pressScale] : undefined,
  );

  return (
    <AnimatedPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      onPressIn={() => {
        if (!disabled && !reducedMotion) {
          pressScale.value = withSpring(0.93, SPRING_PRESS);
        }
      }}
      onPressOut={() => {
        if (!reducedMotion) {
          pressScale.value = withSpring(1, SPRING_PRESS);
        }
      }}
      style={[
        styles.control,
        { width, height },
        style,
        selected && styles.selected,
        disabled && styles.disabled,
        pressStyle,
      ]}
    >
      {children}
    </AnimatedPressable>
  );
}

function ClusterButton({
  label,
  children,
  onPress,
  disabled = false,
  selected = false,
  compact = false,
}: {
  label: string;
  children: React.ReactNode;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  compact?: boolean;
}) {
  const styles = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const pressScale = useSharedValue(1);

  const pressStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: pressScale.value }] }),
    Platform.OS === 'web' ? [pressScale] : undefined,
  );

  return (
    <AnimatedPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      onPressIn={() => {
        if (!disabled && !reducedMotion) {
          pressScale.value = withSpring(0.91, SPRING_PRESS);
        }
      }}
      onPressOut={() => {
        if (!reducedMotion) {
          pressScale.value = withSpring(1, SPRING_PRESS);
        }
      }}
      hitSlop={4}
      style={[
        styles.clusterBtn,
        compact && styles.clusterBtnHorizontal,
        selected && styles.clusterBtnSelected,
        disabled && styles.disabled,
        pressStyle,
      ]}
    >
      {children}
    </AnimatedPressable>
  );
}

const PULSE_EASE_OUT = Easing.out(Easing.cubic);

const WEB_HUD_GLASS_STYLE: ViewStyle | null =
  Platform.OS === 'web'
    ? ({
        backdropFilter: 'blur(18px) saturate(160%)',
        WebkitBackdropFilter: 'blur(18px) saturate(160%)',
      } as unknown as ViewStyle)
    : null;

function formatMapBaseCode(mapCode: string, versionNo: number): string {
  const trimmed = mapCode.trim();
  if (!trimmed || !Number.isFinite(versionNo) || versionNo < 0) return mapCode;
  const suffixPattern = new RegExp(`[-_\\s]*v0*${Math.trunc(versionNo)}$`, 'i');
  const stripped = trimmed.replace(suffixPattern, '').trim();
  return stripped || trimmed;
}

export function MapTopStatusPill({
  mapCode,
  versionNo,
  updateMode,
  zonesVisible,
  onPressZonesHidden,
}: {
  mapCode: string;
  versionNo: number;
  updateMode: MapUpdateMode;
  zonesVisible: boolean;
  onPressZonesHidden?: () => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const pulse = useSharedValue(0);

  useEffect(() => {
    cancelAnimation(pulse);
    if (updateMode !== 'live' || reducedMotion) {
      pulse.value = 0;
      return;
    }
    pulse.value = 0;
    pulse.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 1800, easing: PULSE_EASE_OUT }),
        withDelay(600, withTiming(0, { duration: 0 })),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(pulse);
  }, [updateMode, reducedMotion, pulse]);

  const pulseRingStyle = useAnimatedStyle(
    () => ({
      opacity: interpolate(pulse.value, [0, 1], [0.45, 0]),
      transform: [{ scale: interpolate(pulse.value, [0, 1], [0.55, 1.45]) }],
    }),
    Platform.OS === 'web' ? [pulse] : undefined,
  );

  const dotColor =
    updateMode === 'live'
      ? colors.success
      : updateMode === 'paused'
      ? colors.warning
      : updateMode === 'unavailable'
      ? colors.danger
      : colors.primary;

  const statusText =
    updateMode === 'live'
      ? 'Live'
      : updateMode === 'paused'
      ? 'Paused'
      : updateMode === 'unavailable'
      ? 'Offline'
      : 'Polling · 5s';

  const baseCode = formatMapBaseCode(mapCode, versionNo);

  return (
    <View style={styles.topLeftStack} pointerEvents="box-none">
      <View
        style={[styles.statusPill, WEB_HUD_GLASS_STYLE]}
        pointerEvents="none"
      >
        <View style={styles.statusGroup}>
          <View style={styles.beaconSlot}>
            {updateMode === 'live' && !reducedMotion ? (
              <Animated.View
                style={[
                  styles.pulseRing,
                  { backgroundColor: dotColor },
                  pulseRingStyle,
                ]}
              />
            ) : (
              <View style={[styles.pulseRing, { backgroundColor: dotColor, opacity: 0.22 }]} />
            )}
            <View style={[styles.liveDot, { backgroundColor: dotColor }]} />
          </View>
          <Text
            variant="caption"
            color="textPrimary"
            numberOfLines={1}
            maxFontSizeMultiplier={1.25}
            style={styles.statusLabel}
          >
            {statusText}
          </Text>
        </View>

        <View style={styles.statusDivider} />

        <View style={styles.mapIdentityGroup}>
          <Text
            variant="caption"
            color="textSecondary"
            numberOfLines={1}
            maxFontSizeMultiplier={1.25}
            style={styles.mapTagText}
          >
            {baseCode}
          </Text>
          <View style={styles.versionChip}>
            <Text
              variant="caption"
              color="textSecondary"
              numberOfLines={1}
              maxFontSizeMultiplier={1.2}
              style={styles.versionChipText}
            >
              {`v${versionNo}`}
            </Text>
          </View>
        </View>
      </View>

      {!zonesVisible ? (
        <Pressable
          onPress={onPressZonesHidden}
          disabled={!onPressZonesHidden}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={t('Zones Hidden')}
          style={({ pressed }) => [styles.zonesWarningChip, pressed && styles.pressedScale]}
        >
          <AlertTriangle size={12} color={colors.warningText} strokeWidth={1.9} />
          <Text variant="caption" fontWeight="600" color="warningText" maxFontSizeMultiplier={1.25}>
            Zones Hidden
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function MapToolCluster({
  horizontal = false,
  legendOpen,
  showFollow = true,
  following,
  canFollow,
  onLayers,
  onLegend,
  onFollow,
}: {
  horizontal?: boolean;
  legendOpen: boolean;
  showFollow?: boolean;
  following: boolean;
  canFollow: boolean;
  onLayers: () => void;
  onLegend: () => void;
  onFollow: () => void;
}) {
  const { colors, isDark } = useTheme();
  const styles = useThemedStyles(createStyles);
  const iconSize = horizontal ? 16 : 17;
  const selectedIconColor = colors.darkActionText;

  return (
    <View style={[styles.clusterPill, WEB_HUD_GLASS_STYLE, horizontal && styles.clusterRow]}>
      <ClusterButton label="Map layers and locations" compact={horizontal} onPress={onLayers}>
        <Layers size={iconSize} color={colors.textPrimary} strokeWidth={1.85} />
      </ClusterButton>
      <View style={horizontal ? styles.dividerV : styles.dividerH} />
      <ClusterButton label="Map legend" compact={horizontal} selected={legendOpen} onPress={onLegend}>
        <BookOpen
          size={iconSize}
          color={legendOpen ? selectedIconColor : colors.textPrimary}
          strokeWidth={1.85}
        />
      </ClusterButton>
      {showFollow ? (
        <>
          <View style={horizontal ? styles.dividerV : styles.dividerH} />
          <ClusterButton
            label={following ? 'Stop following robot' : 'Follow selected robot'}
            compact={horizontal}
            disabled={!canFollow && !following}
            selected={following}
            onPress={onFollow}
          >
            <LocateFixed
              size={iconSize}
              color={following ? selectedIconColor : colors.textPrimary}
              strokeWidth={1.85}
            />
          </ClusterButton>
        </>
      ) : null}
    </View>
  );
}

export function MapCameraCluster({
  horizontal = false,
  zoom,
  onFit,
  onZoom,
}: {
  horizontal?: boolean;
  zoom: number;
  onFit: () => void;
  onZoom: (factor: number) => void;
}) {
  const colors = useThemeColors();
  const styles = useThemedStyles(createStyles);
  const iconSize = horizontal ? 16 : 17;

  return (
    <View style={[styles.clusterPill, WEB_HUD_GLASS_STYLE, horizontal && styles.clusterRow]}>
      <ClusterButton label="Zoom in" compact={horizontal} disabled={zoom >= 8} onPress={() => onZoom(2)}>
        <SharpPlus size={iconSize} color={colors.textPrimary} strokeWidth={1.85} />
      </ClusterButton>
      <View style={horizontal ? styles.dividerV : styles.dividerH} />
      <ClusterButton label="Zoom out" compact={horizontal} disabled={zoom <= 1} onPress={() => onZoom(0.5)}>
        <SharpMinus size={iconSize} color={colors.textPrimary} strokeWidth={1.85} />
      </ClusterButton>
      <View style={horizontal ? styles.dividerV : styles.dividerH} />
      <ClusterButton label="Fit map" compact={horizontal} onPress={onFit}>
        <Focus size={iconSize} color={colors.textPrimary} strokeWidth={1.85} />
      </ClusterButton>
    </View>
  );
}

export function MapHud({
  horizontal,
  zoom,
  following,
  canFollow,
  onFit,
  onZoom,
  onFollow,
  onLayers,
}: {
  horizontal: boolean;
  zoom: number;
  following: boolean;
  canFollow: boolean;
  onFit: () => void;
  onZoom: (factor: number) => void;
  onFollow: () => void;
  onLayers: () => void;
}) {
  return (
    <View style={{ gap: 6, flexDirection: horizontal ? 'row' : 'column', alignItems: 'center' }}>
      <MapToolCluster
        horizontal={horizontal}
        legendOpen={false}
        following={following}
        canFollow={canFollow}
        onLayers={onLayers}
        onLegend={onLayers}
        onFollow={onFollow}
      />
      <MapCameraCluster horizontal={horizontal} zoom={zoom} onFit={onFit} onZoom={onZoom} />
    </View>
  );
}

/**
 * Compact horizontal orientation crosshair (`↑` north-up) paired with a live
 * tabular-monospace `(x, y)` coordinate readout.
 */
export function MapOrientationBox({
  x,
  y,
  compact = false,
}: {
  x: number | null;
  y: number | null;
  compact?: boolean;
}) {
  const colors = useThemeColors();
  const styles = useThemedStyles(createStyles);

  const axisSize = compact ? 18 : 20;
  const cx = axisSize / 2;
  const cy = Math.round(axisSize * 0.54);
  const fmt = (value: number | null) =>
    value !== null && Number.isFinite(value) ? `${value.toFixed(2)}m` : '--';

  return (
    <View style={[styles.orientBox, WEB_HUD_GLASS_STYLE, compact && styles.orientBoxCompact]}>
      <Svg width={axisSize} height={axisSize} viewBox={`0 0 ${axisSize} ${axisSize}`}>
        <Line
          x1={cx}
          y1={2}
          x2={cx}
          y2={axisSize - 2}
          stroke={colors.textSecondary}
          strokeOpacity={0.75}
          strokeWidth={1.25}
        />
        <Path
          d={`M${cx - 3} 5.2 L${cx} 2 L${cx + 3} 5.2`}
          fill="none"
          stroke={colors.textSecondary}
          strokeOpacity={0.9}
          strokeWidth={1.25}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <Line
          x1={2}
          y1={cy}
          x2={axisSize - 2}
          y2={cy}
          stroke={colors.textSecondary}
          strokeOpacity={0.65}
          strokeWidth={1.25}
        />
        <Circle cx={cx} cy={cy} r={2} fill={colors.textPrimary} />
      </Svg>

      <View style={styles.orientDivider} />

      <View style={styles.coordGroup}>
        <Text
          variant="caption"
          numberOfLines={1}
          maxFontSizeMultiplier={1.15}
          style={[styles.coordText, compact && styles.coordTextCompact]}
        >
          {`X ${fmt(x)}`}
        </Text>
        <Text
          variant="caption"
          numberOfLines={1}
          maxFontSizeMultiplier={1.15}
          style={[styles.coordText, compact && styles.coordTextCompact]}
        >
          {`Y ${fmt(y)}`}
        </Text>
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    control: {
      width: 48,
      height: 48,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 12,
      backgroundColor: isDark ? 'rgba(18, 20, 26, 0.84)' : 'rgba(255, 255, 255, 0.88)',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.08)',
    },
    selected: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(18, 19, 23, 0.08)',
      borderColor: isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(18, 19, 23, 0.18)',
    },
    pressed: { opacity: 0.78 },
    pressedScale: { opacity: 0.85, transform: [{ scale: 0.94 }] },
    disabled: { opacity: 0.36 },

    topLeftStack: {
      gap: 6,
      alignItems: 'flex-start',
      maxWidth: '100%',
    },
    statusPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      height: 36,
      maxWidth: '100%',
      paddingLeft: 11,
      paddingRight: 6,
      borderRadius: 999,
      backgroundColor: isDark ? 'rgba(18, 20, 26, 0.84)' : 'rgba(255, 255, 255, 0.86)',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.08)',
      ...shadows.sm,
    },
    statusGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    beaconSlot: {
      width: 14,
      height: 14,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
    },
    pulseRing: {
      position: 'absolute',
      width: 12,
      height: 12,
      borderRadius: 6,
    },
    liveDot: {
      width: 6.5,
      height: 6.5,
      borderRadius: 3.25,
    },
    statusLabel: {
      fontSize: 12,
      lineHeight: 15,
      fontWeight: '600',
      letterSpacing: -0.1,
    },
    statusDivider: {
      width: 1,
      height: 12,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(18, 19, 23, 0.11)',
    },
    mapIdentityGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 1,
      minWidth: 0,
    },
    mapTagText: {
      flexShrink: 1,
      fontSize: 12,
      lineHeight: 15,
      fontWeight: '600',
      fontFamily: typography.fontMono,
      letterSpacing: 0.15,
    },
    versionChip: {
      height: 22,
      paddingHorizontal: 7,
      borderRadius: 999,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.06)',
    },
    versionChipText: {
      fontSize: 10.5,
      lineHeight: 13,
      fontWeight: '600',
      fontFamily: typography.fontMono,
      fontVariant: ['tabular-nums'],
    },
    zonesWarningChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      minHeight: 32,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: isDark ? 'rgba(45, 34, 18, 0.95)' : colors.warningBg,
      borderWidth: 1,
      borderColor: colors.warningBorder,
      ...shadows.sm,
    },

    clusterPill: {
      borderRadius: 23,
      padding: 3,
      backgroundColor: isDark ? 'rgba(18, 20, 26, 0.84)' : 'rgba(255, 255, 255, 0.88)',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.08)',
      alignItems: 'center',
      ...shadows.md,
    },
    clusterRow: {
      flexDirection: 'row',
      borderRadius: 21,
    },
    clusterBtn: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
    },
    clusterBtnHorizontal: {
      width: 36,
      height: 36,
      borderRadius: 18,
    },
    clusterBtnSelected: {
      backgroundColor: colors.darkAction,
    },
    dividerH: {
      width: 22,
      height: 1,
      backgroundColor: colors.mapHudBorder,
      marginVertical: 1,
    },
    dividerV: {
      width: 1,
      height: 18,
      backgroundColor: colors.mapHudBorder,
      marginHorizontal: 1,
    },

    orientBox: {
      flexDirection: 'row',
      alignItems: 'center',
      borderRadius: 19,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.08)',
      backgroundColor: isDark ? 'rgba(18, 20, 26, 0.84)' : 'rgba(255, 255, 255, 0.88)',
      paddingHorizontal: 9,
      paddingVertical: 5,
      gap: 7,
      ...shadows.sm,
    },
    orientBoxCompact: {
      borderRadius: 17,
      paddingHorizontal: 8,
      paddingVertical: 4,
      gap: 6,
    },
    orientDivider: {
      width: 1,
      height: 18,
      backgroundColor: colors.mapHudBorder,
    },
    coordGroup: {
      alignItems: 'flex-start',
      gap: 1,
    },
    coordText: {
      fontSize: 10,
      lineHeight: 12,
      fontFamily: typography.fontMono,
      fontVariant: ['tabular-nums'],
      color: colors.textPrimary,
      fontWeight: '600',
    },
    coordTextCompact: {
      fontSize: 9.5,
      lineHeight: 11.5,
    },
  });
