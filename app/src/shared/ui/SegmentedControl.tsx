import React, { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { SPRING_SNAP, TIMING_FAST, useReducedMotionPreference } from '../motion';
import { ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { ThemeShadows } from '../theme/shadows';
import { useThemedStyles } from '../theme/ThemeContext';
import { Text } from './Text';

export interface SegmentedControlOption<TValue extends string = string> {
  label: string;
  value: TValue;
  badge?: number;
}

export interface SegmentedControlProps<TValue extends string = string> {
  options: ReadonlyArray<SegmentedControlOption<TValue>>;
  value: TValue;
  onChange: (value: TValue) => void;
  size?: 'sm' | 'md';
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

const TRACK_GAP = 2;

/**
 * Tab bar for switching a view in place (My Jobs / Global Pool / History).
 *
 * Every segment is `flex: 1`, so the control always fills its container and the
 * labels stay centred no matter how uneven the text lengths are. A single
 * GPU-translated white active thumb glides smoothly behind the labels with
 * critically damped spring physics (no overshoot) and cleanly hides when no
 * option matches `value` (e.g. custom layer presets or unanswered boolean controls).
 */
export function SegmentedControl<TValue extends string = string>({
  options,
  value,
  onChange,
  size = 'md',
  accessibilityLabel,
  style,
}: SegmentedControlProps<TValue>) {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const isSm = size === 'sm';
  const trackPadding = isSm ? 3 : 4;
  const count = options.length;
  const activeIndex = options.findIndex((opt) => opt.value === value);

  const [trackWidth, setTrackWidth] = useState(0);
  const innerWidth = Math.max(0, trackWidth - trackPadding * 2);
  const segmentWidth = count > 0 && innerWidth > 0 ? (innerWidth - TRACK_GAP * (count - 1)) / count : 0;

  const hasPositionedRef = useRef(false);
  const thumbX = useSharedValue(0);
  const thumbOpacity = useSharedValue(activeIndex >= 0 ? 1 : 0);

  useEffect(() => {
    if (segmentWidth <= 0) return;
    if (activeIndex < 0) {
      thumbOpacity.value = reducedMotion ? 0 : withTiming(0, TIMING_FAST);
      return;
    }
    const targetX = activeIndex * (segmentWidth + TRACK_GAP);
    if (!hasPositionedRef.current || reducedMotion) {
      hasPositionedRef.current = true;
      thumbX.value = targetX;
      thumbOpacity.value = 1;
      return;
    }
    thumbX.value = withSpring(targetX, SPRING_SNAP);
    thumbOpacity.value = withTiming(1, TIMING_FAST);
  }, [activeIndex, segmentWidth, reducedMotion, thumbX, thumbOpacity]);

  useEffect(() => {
    return () => {
      cancelAnimation(thumbX);
      cancelAnimation(thumbOpacity);
    };
  }, [thumbX, thumbOpacity]);

  const thumbAnimatedStyle = useAnimatedStyle(
    () => ({
      opacity: thumbOpacity.value,
      transform: [{ translateX: thumbX.value }],
    }),
    Platform.OS === 'web' ? [thumbX, thumbOpacity] : undefined,
  );

  const showFallbackStaticActive = segmentWidth <= 0;

  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel ? translateText(accessibilityLabel) : undefined}
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (nextWidth > 0 && Math.abs(nextWidth - trackWidth) > 0.5) {
          setTrackWidth(nextWidth);
        }
      }}
      style={[styles.track, isSm ? styles.trackSm : styles.trackMd, style]}
    >
      {segmentWidth > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.slidingThumb,
            {
              top: trackPadding,
              bottom: trackPadding,
              left: trackPadding,
              width: segmentWidth,
            },
            thumbAnimatedStyle,
          ]}
        />
      ) : null}

      {options.map((option) => {
        const isActive = option.value === value;
        const showBadge = option.badge !== undefined && option.badge > 0;
        const baseLabel = translateText(option.label);
        return (
          <Pressable
            key={option.value}
            onPress={() => onChange(option.value)}
            accessibilityRole="tab"
            accessibilityState={{ selected: isActive }}
            accessibilityLabel={showBadge ? `${baseLabel} (${option.badge})` : baseLabel}
            /**
             * `hitSlop` only exists for `sm`, where the caller has squeezed the
             * control into a filter strip. `md` is already at the 44pt floor.
             */
            hitSlop={isSm ? { top: 6, bottom: 6 } : undefined}
            style={({ pressed }) => [
              styles.segment,
              showFallbackStaticActive && isActive && styles.segmentActive,
              pressed && !isActive && styles.segmentPressed,
            ]}
          >
            <Text
              variant={isSm ? 'caption' : 'label'}
              color={isActive ? colors.textPrimary : colors.textSecondary}
              numberOfLines={1}
              style={[styles.label, isActive ? styles.labelActive : null]}
            >
              {option.label}
            </Text>
            {showBadge ? (
              <View style={[styles.badge, isActive ? styles.badgeActive : styles.badgeInactive]}>
                <Text
                  variant="caption"
                  color={isActive ? colors.textPrimary : colors.textSecondary}
                  style={styles.badgeText}
                >
                  {option.badge}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const createStyles = (colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    track: {
      position: 'relative',
      flexDirection: 'row',
      alignSelf: 'stretch',
      backgroundColor: isDark ? 'rgba(118, 118, 128, 0.24)' : 'rgba(118, 118, 128, 0.11)',
      borderCurve: 'continuous',
      gap: TRACK_GAP,
    },
    trackSm: {
      borderRadius: 11,
      padding: 3,
    },
    trackMd: {
      minHeight: 48,
      borderRadius: 12,
      padding: 4,
    },
    slidingThumb: {
      position: 'absolute',
      borderRadius: 8,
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
    segment: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      minHeight: 44,
      minWidth: 0,
      paddingHorizontal: 6,
      borderRadius: 8,
      borderCurve: 'continuous',
      zIndex: 1,
    },
    segmentActive: {
      backgroundColor: isDark ? '#3a3b40' : '#ffffff',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.04)',
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: isDark ? 0.28 : 0.08,
      shadowRadius: 3,
      elevation: 1,
    },
    segmentPressed: {
      opacity: 0.6,
    },
    label: {
      flexShrink: 1,
      minWidth: 0,
    },
    labelActive: {
      fontWeight: '600',
    },
    badge: {
      minWidth: 18,
      height: 18,
      paddingHorizontal: 4,
      borderRadius: 9,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    badgeActive: {
      backgroundColor: colors.surfaceMuted,
    },
    badgeInactive: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.08)',
    },
    badgeText: {
      fontSize: 12,
      lineHeight: 14,
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
    },
  });