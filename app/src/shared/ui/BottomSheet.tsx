import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DimensionValue,
  Keyboard,
  KeyboardAvoidingView,
  LayoutAnimation,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  View,
  ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  EASE_OUT,
  SPRING_SHEET,
  TIMING_FAST,
  useReducedMotionPreference,
} from '../motion';
import { ThemeColors } from '../theme/colors';
import { useThemedStyles } from '../theme/ThemeContext';

interface BottomSheetProps {
  visible?: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  dismissible?: boolean;
  children: React.ReactNode;
  accessibilityLabel?: string;
  autoHeight?: boolean;
  floating?: boolean;
}

const WEB_FLOATING_GLASS_STYLE: ViewStyle | null =
  Platform.OS === 'web'
    ? ({
        backdropFilter: 'blur(24px) saturate(180%)',
        WebkitBackdropFilter: 'blur(24px) saturate(180%)',
      } as unknown as ViewStyle)
    : null;

/** Tracks Android soft keyboard height inside translucent `<Modal>` windows where `adjustResize` does not apply. */
export function useAndroidKeyboardInset(active = true): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'android' || !active) {
      setHeight(0);
      return;
    }
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      setHeight(event.endCoordinates?.height ?? 0);
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [active]);
  return height;
}

export function BottomSheet({
  visible = true,
  onClose,
  onDismiss,
  dismissible = true,
  children,
  accessibilityLabel = 'task details',
  autoHeight = false,
  floating = false,
}: BottomSheetProps) {
  const insets = useSafeAreaInsets();
  const styles = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const [expanded, setExpanded] = useState(false);
  const [availableHeight, setAvailableHeight] = useState(0);
  const [rendered, setRendered] = useState(visible);
  const [iosKeepMounted, setIosKeepMounted] = useState(visible);
  const openSV = useSharedValue(visible ? 1 : 0);
  const dragYSV = useSharedValue(0);
  const sheetHeightSV = useSharedValue(480);
  const swipeDismissingRef = useRef(false);
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const renderedRef = useRef(rendered);
  renderedRef.current = rendered;
  const androidKeyboardInset = useAndroidKeyboardInset(visible);

  const finishClose = useCallback(() => {
    if (visibleRef.current) return;
    renderedRef.current = false;
    setRendered(false);
    if (Platform.OS !== 'ios') {
      onDismissRef.current?.();
    }
  }, []);

  useEffect(() => {
    if (visible) {
      closingRef.current = false;
      swipeDismissingRef.current = false;
      setExpanded(false);
      renderedRef.current = true;
      setRendered(true);
      if (Platform.OS === 'ios') setIosKeepMounted(true);
      cancelAnimation(openSV);
      cancelAnimation(dragYSV);
      dragYSV.value = 0;
      openSV.value = 0;
      openSV.value = reducedMotion ? withTiming(1, TIMING_FAST) : withSpring(1, SPRING_SHEET);
    } else if (renderedRef.current) {
      if (swipeDismissingRef.current) {
        // Swipe gesture already owns the exit slide from the finger's release position.
        return;
      }
      cancelAnimation(openSV);
      const exitDuration = reducedMotion ? 110 : floating ? 150 : 185;
      openSV.value = withTiming(0, { duration: exitDuration, easing: EASE_OUT }, (finished) => {
        if (finished) {
          scheduleOnRN(finishClose);
        }
      });
    }
  }, [visible, reducedMotion, floating, openSV, dragYSV, finishClose]);

  useEffect(() => {
    return () => {
      cancelAnimation(openSV);
      cancelAnimation(dragYSV);
    };
  }, [openSV, dragYSV]);

  const requestClose = useCallback((fromSwipe = false) => {
    if (!dismissibleRef.current || closingRef.current) return;
    closingRef.current = true;
    swipeDismissingRef.current = fromSwipe;
    onCloseRef.current();
  }, []);

  const toggleExpanded = useCallback((next?: boolean) => {
    if (Platform.OS !== 'web' && !reducedMotion) {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    setExpanded((prev) => (typeof next === 'boolean' ? next : !prev));
  }, [reducedMotion]);

  const handlePanGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-6, 6])
        .failOffsetX([-24, 24])
        .onUpdate((event) => {
          if (event.translationY >= 0) {
            dragYSV.value = dismissible ? event.translationY : Math.min(event.translationY * 0.22, 28);
          } else {
            dragYSV.value = Math.max(event.translationY * 0.22, -28);
          }
        })
        .onEnd((event) => {
          const dy = event.translationY;
          const vy = event.velocityY;
          if (!expanded && (dy > 80 || vy > 650)) {
            if (!dismissible) {
              dragYSV.value = withSpring(0, SPRING_SHEET);
              return;
            }
            const exitTarget = Math.max(sheetHeightSV.value + 32, availableHeight * 0.65, 360);
            const remaining = Math.max(40, exitTarget - Math.max(0, dy));
            const speed = Math.max(vy, 1400);
            const swipeDuration = Math.max(115, Math.min(200, Math.round((remaining / speed) * 1000)));
            scheduleOnRN(requestClose, true);
            dragYSV.value = withTiming(exitTarget, { duration: swipeDuration, easing: EASE_OUT }, (finished) => {
              if (finished) {
                scheduleOnRN(finishClose);
              }
            });
            return;
          }
          if (dy < -35 && !expanded) {
            scheduleOnRN(toggleExpanded, true);
          } else if (dy > 35 && expanded) {
            scheduleOnRN(toggleExpanded, false);
          }
          dragYSV.value = withSpring(0, SPRING_SHEET);
        }),
    [availableHeight, dismissible, dragYSV, expanded, finishClose, requestClose, sheetHeightSV, toggleExpanded],
  );

  const backdropAnimStyle = useAnimatedStyle(
    () => {
      const travel = Math.max(sheetHeightSV.value, 260);
      const dragDim = dragYSV.value > 0
        ? interpolate(dragYSV.value, [0, travel], [1, 0])
        : 1;
      return {
        opacity: Math.max(0, Math.min(1, openSV.value * dragDim)),
      };
    },
    Platform.OS === 'web' ? [openSV, dragYSV, sheetHeightSV] : undefined,
  );

  const sheetAnimStyle = useAnimatedStyle(
    () => {
      if (reducedMotion) {
        return {
          opacity: openSV.value,
          transform: [{ translateY: dragYSV.value }],
        };
      }
      if (floating) {
        const enterY = interpolate(openSV.value, [0, 1], [44, 0]);
        const enterScale = interpolate(openSV.value, [0, 1], [0.965, 1]);
        return {
          opacity: openSV.value,
          transform: [{ translateY: enterY + dragYSV.value }, { scale: enterScale }],
        };
      }
      // Docked bottom sheet: solid full-height push up from the bottom edge (no ghost fade/scale).
      const travel = Math.max(sheetHeightSV.value + 24, 340);
      const enterY = interpolate(openSV.value, [0, 1], [travel, 0]);
      return {
        opacity: 1,
        transform: [{ translateY: enterY + dragYSV.value }],
      };
    },
    Platform.OS === 'web' ? [openSV, dragYSV, sheetHeightSV, floating, reducedMotion] : undefined,
  );

  const floatingBottom = Math.max(insets.bottom, 14);
  const verticalSlack = floating ? insets.top + floatingBottom + 12 : insets.top + 12;

  const heightStyle: ViewStyle = autoHeight
    ? {
        maxHeight: (availableHeight
          ? Math.min(availableHeight * (expanded ? 0.94 : 0.84), Math.max(120, availableHeight - verticalSlack))
          : '84%') as DimensionValue,
      }
    : {
        height: (availableHeight
          ? Math.min(availableHeight * (expanded ? 0.94 : 0.72), Math.max(120, availableHeight - verticalSlack))
          : '72%') as DimensionValue,
      };

  if (!rendered) {
    if (Platform.OS === 'ios' && iosKeepMounted) {
      return (
        <Modal
          visible={false}
          transparent
          animationType="none"
          onRequestClose={onClose}
          onDismiss={() => {
            setIosKeepMounted(false);
            onDismiss?.();
          }}
        >
          <View />
        </Modal>
      );
    }
    return null;
  }

  return (
    <Modal
      visible={rendered}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={dismissible ? () => requestClose(false) : () => {}}
      onDismiss={() => {
        setIosKeepMounted(false);
        onDismiss?.();
      }}
    >
      {/* Android Modal spawns a separate Dialog window; local GestureHandlerRootView enables RNGH inside it. */}
      <GestureHandlerRootView style={styles.keyboard}>
        <KeyboardAvoidingView
          style={[
            styles.keyboard,
            Platform.OS === 'android' && androidKeyboardInset > 0
              ? { paddingBottom: androidKeyboardInset }
              : undefined,
          ]}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View
            style={[styles.overlay, floating && styles.overlayFloating]}
            onLayout={event => setAvailableHeight(event.nativeEvent.layout.height)}
          >
            <Animated.View style={[styles.backdrop, backdropAnimStyle]}>
              <Pressable
                style={StyleSheet.absoluteFill}
                disabled={!dismissible}
                onPress={dismissible ? () => requestClose(false) : undefined}
                accessibilityRole="button"
                accessibilityLabel={`Dismiss ${accessibilityLabel}`}
              />
            </Animated.View>
            <Animated.View
              accessibilityViewIsModal
              onAccessibilityEscape={dismissible ? () => requestClose(false) : undefined}
              onLayout={(event) => {
                const h = event.nativeEvent.layout.height;
                if (h > 40) sheetHeightSV.value = h;
              }}
              style={[
                styles.sheet,
                floating && styles.sheetFloating,
                floating && WEB_FLOATING_GLASS_STYLE,
                heightStyle,
                sheetAnimStyle,
                floating
                  ? { marginBottom: floatingBottom, paddingBottom: 4 }
                  : { paddingBottom: Math.max(insets.bottom, 16) },
              ]}
            >
              <GestureDetector gesture={handlePanGesture}>
                <View>
                  <Pressable
                    onPress={() => toggleExpanded()}
                    hitSlop={{ top: 8, bottom: 8, left: 24, right: 24 }}
                    accessibilityRole="button"
                    accessibilityLabel={`${expanded ? 'Collapse' : 'Expand'} ${accessibilityLabel}`}
                    accessibilityState={{ expanded }}
                    style={styles.handleTarget}
                  >
                    <View style={styles.handle} />
                  </Pressable>
                </View>
              </GestureDetector>
              {children}
            </Animated.View>
          </View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors, _shadows: unknown, isDark: boolean) =>
  StyleSheet.create({
    keyboard: { flex: 1 },
    overlay: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
    backdrop: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      backgroundColor: colors.overlay,
    },
    overlayFloating: { paddingHorizontal: 14 },
    sheet: {
      width: '100%',
      maxWidth: 560,
      backgroundColor: colors.surface,
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      borderCurve: 'continuous',
      overflow: 'hidden',
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: -6 },
      shadowOpacity: isDark ? 0.5 : 0.12,
      shadowRadius: 20,
      elevation: 16,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    sheetFloating: {
      maxWidth: 540,
      borderRadius: 24,
      borderWidth: 1,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.10)',
      backgroundColor:
        Platform.OS === 'web'
          ? isDark
            ? 'rgba(21, 23, 28, 0.94)'
            : 'rgba(255, 255, 255, 0.95)'
          : colors.surface,
      shadowOffset: { width: 0, height: 12 },
      shadowOpacity: isDark ? 0.55 : 0.18,
      shadowRadius: 28,
      elevation: 20,
    },
    handleTarget: { minHeight: 32, paddingTop: 8, paddingBottom: 6, alignItems: 'center', justifyContent: 'center' },
    handle: {
      width: 36,
      height: 5,
      borderRadius: 2.5,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(60, 60, 67, 0.28)',
    },
  });
