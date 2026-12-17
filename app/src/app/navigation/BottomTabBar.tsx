import React, { useCallback, useEffect, useRef } from 'react';
import { LayoutChangeEvent, Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Path, Rect, Svg } from 'react-native-svg';
import {
  EASE_OUT,
  SPRING_POP,
  SPRING_PRESS,
  SPRING_SNAP,
  useReducedMotionPreference,
} from '../../shared/motion';
import { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { MainTab, useNavigation } from './NavigationContext';

/** Height of the tab row itself, excluding the bottom safe-area inset. */
const TAB_ROW_HEIGHT = 48;
const PILL_WIDTH = 56;
const PILL_HEIGHT = 32;

/** Fallback bottom padding when the platform reports no inset. */
const FALLBACK_BOTTOM_INSET = 10;

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/**
 * Minimalist, Icon-Only Bottom Navigation.
 *
 * 3 Core Tabs for Warehouse Operators:
 *   1. Home      — Live Telemetry Facility Map & Next Handover Task
 *   2. Jobs      — Task Execution Center (My Tasks, Fleet Queue, History)
 *   3. Transport — Dispatch & Transport Requests
 *
 * Designed with Calm Operations monochrome precision:
 *   - Icon-only: outline when inactive, solid filled when active.
 *   - Touch targets: >= 64pt width x 48pt height.
 */
function TabGlyph({
  tab,
  active,
  ink,
  cutout,
}: {
  tab: MainTab;
  active: boolean;
  ink: string;
  cutout: string;
}) {
  if (tab === 'home') {
    const housePath =
      'M3 10.5a2 2 0 0 1 .71-1.53l7-5.85a2 2 0 0 1 2.58 0l7 5.85A2 2 0 0 1 21 10.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8.5Z';
    return (
      <Svg width={24} height={24} viewBox="0 0 24 24">
        {active ? (
          <>
            <Path
              d={housePath}
              fill={ink}
              stroke={ink}
              strokeWidth={1.5}
              strokeLinejoin="round"
            />
            <Path d="M9.2 21.8V14.2a1 1 0 0 1 1-1h3.6a1 1 0 0 1 1 1v7.6Z" fill={cutout} />
          </>
        ) : (
          <>
            <Path
              d={housePath}
              fill="none"
              stroke={ink}
              strokeWidth={1.9}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M9 21v-7a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v7"
              fill="none"
              stroke={ink}
              strokeWidth={1.9}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
      </Svg>
    );
  }

  if (tab === 'jobs') {
    return (
      <Svg width={24} height={24} viewBox="0 0 24 24">
        {active ? (
          <>
            <Rect x={3.75} y={4} width={16.5} height={18} rx={2.5} fill={ink} />
            <Rect
              x={7.75}
              y={1.8}
              width={8.5}
              height={4.4}
              rx={1.6}
              fill={ink}
              stroke={cutout}
              strokeWidth={1.5}
            />
            <Path
              d="M8.2 11.5h.01M11.5 11.5h4.5M8.2 16h.01M11.5 16h4.5"
              stroke={cutout}
              strokeWidth={2}
              strokeLinecap="round"
            />
          </>
        ) : (
          <>
            <Rect x={8} y={2} width={8} height={4} rx={1.2} fill="none" stroke={ink} strokeWidth={1.9} />
            <Path
              d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"
              fill="none"
              stroke={ink}
              strokeWidth={1.9}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M8.2 11.5h.01M11.5 11.5h4.5M8.2 16h.01M11.5 16h4.5"
              stroke={ink}
              strokeWidth={2}
              strokeLinecap="round"
            />
          </>
        )}
      </Svg>
    );
  }

  return (
    <Svg width={24} height={24} viewBox="0 0 24 24">
      <Path
        d="M3 11.2 21 3l-8.2 18-2.2-7.6L3 11.2Z"
        fill={active ? ink : 'none'}
        stroke={ink}
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function AnimatedJobBadge({
  count,
  isActive,
  reducedMotion,
  styles,
}: {
  count: number;
  isActive: boolean;
  reducedMotion: boolean;
  styles: ReturnType<typeof createStyles>;
}) {
  const scale = useSharedValue(1);
  const prevCountRef = useRef(count);

  useEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = count;
    if (reducedMotion || count <= 0) return;
    if (count > prev) {
      cancelAnimation(scale);
      scale.value = withSequence(
        withTiming(1.24, { duration: 110, easing: EASE_OUT }),
        withSpring(1, SPRING_POP),
      );
    }
  }, [count, reducedMotion, scale]);

  const animatedStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: scale.value }] }),
    Platform.OS === 'web' ? [scale] : undefined,
  );

  return (
    <Animated.View style={[styles.badge, isActive && styles.badgeActive, animatedStyle]}>
      <Text variant="caption" color="#ffffff" style={styles.badgeText}>
        {count}
      </Text>
    </Animated.View>
  );
}

function AnimatedTabButton({
  tab,
  label,
  isActive,
  activeJobCount,
  ink,
  cutout,
  reducedMotion,
  onPress,
  onLayout,
  styles,
}: {
  tab: MainTab;
  label: string;
  isActive: boolean;
  activeJobCount: number;
  ink: string;
  cutout: string;
  reducedMotion: boolean;
  onPress: () => void;
  onLayout: (event: LayoutChangeEvent) => void;
  styles: ReturnType<typeof createStyles>;
}) {
  const pressScale = useSharedValue(1);
  const pressStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: pressScale.value }] }),
    Platform.OS === 'web' ? [pressScale] : undefined,
  );

  return (
    <AnimatedPressable
      onPress={onPress}
      onLayout={onLayout}
      onPressIn={() => {
        if (!reducedMotion) {
          pressScale.value = withSpring(0.92, SPRING_PRESS);
        }
      }}
      onPressOut={() => {
        if (!reducedMotion) {
          pressScale.value = withSpring(1, SPRING_PRESS);
        }
      }}
      accessibilityRole="tab"
      accessibilityLabel={label}
      accessibilityState={{ selected: isActive }}
      style={[styles.tabBtn, pressStyle]}
    >
      <View style={styles.iconPill}>
        <View style={styles.iconSlot}>
          <TabGlyph tab={tab} active={isActive} ink={ink} cutout={cutout} />
          {tab === 'jobs' && activeJobCount > 0 ? (
            <AnimatedJobBadge
              count={activeJobCount}
              isActive={isActive}
              reducedMotion={reducedMotion}
              styles={styles}
            />
          ) : null}
        </View>
      </View>
    </AnimatedPressable>
  );
}

export function BottomTabBar() {
  const { activeTab, switchTab, activeJobCount, setDockHeight } = useNavigation();
  const insets = useSafeAreaInsets();
  const { styles, colors, isDark } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const barBg = isDark ? colors.surfaceSubtle : colors.surface;
  const activePillBg = isDark ? '#282b33' : colors.surfaceMuted;

  const tabLayoutsRef = useRef<Partial<Record<MainTab, { x: number; width: number }>>>({});
  const hasMeasuredRef = useRef(false);
  const pillX = useSharedValue(0);
  const pillOpacity = useSharedValue(0);

  const syncPillToTab = useCallback(
    (tab: MainTab, animate: boolean) => {
      const rect = tabLayoutsRef.current[tab];
      if (!rect) return;
      const targetX = rect.x + (rect.width - PILL_WIDTH) / 2;
      if (!hasMeasuredRef.current || !animate || reducedMotion) {
        cancelAnimation(pillX);
        pillX.value = targetX;
        pillOpacity.value = 1;
        hasMeasuredRef.current = true;
      } else {
        pillOpacity.value = 1;
        pillX.value = withSpring(targetX, SPRING_SNAP);
      }
    },
    [pillOpacity, pillX, reducedMotion],
  );

  useEffect(() => {
    syncPillToTab(activeTab, true);
  }, [activeTab, syncPillToTab]);

  const slidingPillStyle = useAnimatedStyle(
    () => ({
      opacity: pillOpacity.value,
      transform: [{ translateX: pillX.value }],
    }),
    Platform.OS === 'web' ? [pillOpacity, pillX] : undefined,
  );

  // For an icon-only tab bar on iOS Face ID devices, trimming 14pt keeps icons comfortably
  // above the ~13pt home indicator without ~49pt of blank whitespace. On Android (3-button or
  // gesture nav), keep the full system inset so the bar never sinks beneath the nav bar.
  const bottomInset =
    Platform.OS === 'ios' && insets.bottom > 16
      ? Math.max(insets.bottom - 14, 16)
      : insets.bottom > 0
        ? insets.bottom
        : FALLBACK_BOTTOM_INSET;

  const handleTabPress = (tab: MainTab) => {
    triggerHaptic('tap');
    switchTab(tab);
  };

  return (
    <View
      accessibilityRole="tablist"
      style={styles.bar}
      onLayout={(e) => setDockHeight(e.nativeEvent.layout.height)}
    >
      <View style={[styles.row, { height: TAB_ROW_HEIGHT }]}>
        <Animated.View
          pointerEvents="none"
          style={[styles.slidingPill, { backgroundColor: activePillBg }, slidingPillStyle]}
        />
        {TABS.map((tab) => {
          const isActive = tab.value === activeTab;

          return (
            <AnimatedTabButton
              key={tab.value}
              tab={tab.value}
              label={tab.label}
              isActive={isActive}
              activeJobCount={activeJobCount}
              ink={colors.foregroundStrong}
              cutout={isActive ? activePillBg : barBg}
              reducedMotion={reducedMotion}
              onPress={() => handleTabPress(tab.value)}
              onLayout={(e) => {
                const { x, width } = e.nativeEvent.layout;
                tabLayoutsRef.current[tab.value] = { x, width };
                if (tab.value === activeTab) {
                  syncPillToTab(activeTab, false);
                }
              }}
              styles={styles}
            />
          );
        })}
      </View>

      {/* Safe-area bottom inset padding */}
      <View style={[styles.safeArea, { height: bottomInset }]} pointerEvents="none" />
    </View>
  );
}

const TABS: ReadonlyArray<{
  label: string;
  value: MainTab;
}> = [
  { label: 'Home', value: 'home' },
  { label: 'Jobs', value: 'jobs' },
  { label: 'Transport', value: 'transport' },
];

const createStyles = (colors: ThemeColors, _shadows: unknown, isDark: boolean) => {
  const barBg = isDark ? colors.surfaceSubtle : colors.surface;
  const activePillBg = isDark ? '#282b33' : colors.surfaceMuted;
  return StyleSheet.create({
    bar: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 90,
      backgroundColor: barBg,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      ...(Platform.OS === 'android' && !isDark ? { elevation: 8 } : null),
    },
    row: {
      position: 'relative',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-around',
      paddingHorizontal: 24,
    },
    slidingPill: {
      position: 'absolute',
      left: 0,
      top: (TAB_ROW_HEIGHT - PILL_HEIGHT) / 2,
      width: PILL_WIDTH,
      height: PILL_HEIGHT,
      borderRadius: radii.full,
      zIndex: 0,
    },
    tabBtn: {
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: 72,
      height: 44,
      paddingHorizontal: 18,
      zIndex: 1,
    },
    iconPill: {
      width: PILL_WIDTH,
      height: PILL_HEIGHT,
      borderRadius: radii.full,
      alignItems: 'center',
      justifyContent: 'center',
    },
    iconSlot: {
      position: 'relative',
      alignItems: 'center',
      justifyContent: 'center',
    },
    /** Alert count badge unified with header notifications. */
    badge: {
      position: 'absolute',
      top: -6,
      right: -13,
      minWidth: 18,
      paddingHorizontal: 4,
      height: 18,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radii.full,
      backgroundColor: colors.danger,
      borderWidth: 1.5,
      borderColor: barBg,
    },
    badgeActive: {
      borderColor: activePillBg,
    },
    badgeText: {
      fontWeight: '800',
      fontSize: 11,
      lineHeight: 13,
      color: '#ffffff',
    },
    safeArea: {
      backgroundColor: barBg,
    },
  });
};