import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { Check } from 'lucide-react-native';
import {
  SPRING_POP,
  SPRING_PRESS,
  TIMING_STANDARD,
  useReducedMotionPreference,
} from '../motion';
import { ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { useThemedStyles } from '../theme/ThemeContext';
import { radii } from '../theme/radii';
import { typography } from '../theme/typography';
import { triggerHaptic } from '../utils/haptics';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

interface HoldToConfirmButtonProps {
  onConfirm: () => void;
  label?: string;
  confirmingLabel?: string;
  holdDurationMs?: number;
  disabled?: boolean;
  style?: ViewStyle;
}

export function HoldToConfirmButton({
  onConfirm,
  label = 'Hold to Confirm',
  confirmingLabel,
  holdDurationMs = 1500,
  disabled = false,
  style,
}: HoldToConfirmButtonProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const [isHolding, setIsHolding] = useState(false);
  const [isHalfway, setIsHalfway] = useState(false);
  const [btnWidth, setBtnWidth] = useState(0);
  const fillSV = useSharedValue(0);
  const scaleSV = useSharedValue(1);
  const halfwayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdingRef = useRef(false);
  const holdTokenRef = useRef(0);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  const clearTimers = () => {
    if (halfwayTimerRef.current) {
      clearTimeout(halfwayTimerRef.current);
      halfwayTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      holdingRef.current = false;
      holdTokenRef.current += 1;
      clearTimers();
      cancelAnimation(fillSV);
      cancelAnimation(scaleSV);
    };
  }, [fillSV, scaleSV]);

  const completeHold = useCallback((token: number) => {
    if (!holdingRef.current || holdTokenRef.current !== token) return;
    holdingRef.current = false;
    clearTimers();
    setIsHolding(false);
    setIsHalfway(false);
    triggerHaptic('success');
    if (!reducedMotion) {
      scaleSV.value = withSequence(
        withSpring(1.02, SPRING_POP),
        withSpring(1, SPRING_PRESS),
      );
    } else {
      scaleSV.value = 1;
    }
    fillSV.value = withTiming(0, TIMING_STANDARD);
    onConfirmRef.current();
  }, [fillSV, scaleSV, reducedMotion]);

  const startHold = () => {
    if (disabled || holdingRef.current) return;
    holdingRef.current = true;
    const token = ++holdTokenRef.current;

    triggerHaptic('hold');
    setIsHolding(true);
    setIsHalfway(false);
    clearTimers();

    if (!reducedMotion) {
      scaleSV.value = withSpring(0.985, SPRING_PRESS);
    }

    halfwayTimerRef.current = setTimeout(() => {
      if (!holdingRef.current || holdTokenRef.current !== token) return;
      setIsHalfway(true);
      triggerHaptic('hold');
    }, Math.round(holdDurationMs * 0.5));

    cancelAnimation(fillSV);
    fillSV.value = 0;
    fillSV.value = withTiming(
      1,
      {
        duration: holdDurationMs,
        easing: Easing.linear,
        reduceMotion: ReduceMotion.Never,
      },
      (finished) => {
        if (finished) {
          scheduleOnRN(completeHold, token);
        }
      },
    );
  };

  const endHold = () => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    holdTokenRef.current += 1;
    clearTimers();
    setIsHolding(false);
    setIsHalfway(false);
    cancelAnimation(fillSV);
    // Asymmetric exit: smooth 220ms ease-out retract instead of harsh snap to 0.
    fillSV.value = reducedMotion ? 0 : withTiming(0, TIMING_STANDARD);
    scaleSV.value = reducedMotion ? 1 : withSpring(1, SPRING_PRESS);
  };

  const resolvedLabel = translateText(isHolding && confirmingLabel ? confirmingLabel : label);

  const containerAnimStyle = useAnimatedStyle(
    () => ({
      transform: [{ scale: scaleSV.value }],
    }),
    Platform.OS === 'web' ? [scaleSV] : undefined,
  );

  // Translate from left edge while scaling on the UI thread (zero layout passes per frame).
  const fillAnimStyle = useAnimatedStyle(
    () => {
      const ratio = fillSV.value;
      if (btnWidth <= 0) {
        return { opacity: ratio > 0 ? 1 : 0, transform: [{ scaleX: ratio }] };
      }
      const half = btnWidth / 2;
      return {
        opacity: ratio > 0.001 ? 1 : 0,
        transform: [{ translateX: -half }, { scaleX: ratio }, { translateX: half }],
      };
    },
    Platform.OS === 'web' ? [fillSV, btnWidth] : undefined,
  );

  return (
    <AnimatedPressable
      onPressIn={startHold}
      onPressOut={endHold}
      disabled={disabled}
      onLayout={(e) => {
        const width = e.nativeEvent.layout.width;
        if (width > 0 && width !== btnWidth) setBtnWidth(width);
      }}
      style={[
        styles.buttonContainer,
        disabled && styles.buttonDisabled,
        containerAnimStyle,
        style,
      ]}
      accessibilityRole="button"
      accessibilityLabel={resolvedLabel}
    >
      {/* Background fill progress driven on native UI thread */}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.progressFill,
          { width: '100%' },
          fillAnimStyle,
        ]}
      />

      {/* Button Content */}
      <View style={styles.contentRow} pointerEvents="none">
        <Check
          size={19}
          color={isHalfway ? colors.textInverse : colors.successText}
          strokeWidth={2.5}
        />
        <Text
          style={[
            styles.label,
            isHalfway && styles.labelInverse,
          ]}
        >
          {resolvedLabel}
        </Text>
      </View>
    </AnimatedPressable>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    buttonContainer: {
      height: 52,
      backgroundColor: colors.successBg,
      borderWidth: 1,
      borderColor: colors.successBorder,
      borderRadius: radii.control,
      position: 'relative',
      overflow: 'hidden',
      justifyContent: 'center',
      alignItems: 'center',
      width: '100%',
    },
    buttonDisabled: {
      opacity: 0.5,
    },
    progressFill: {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      backgroundColor: colors.success,
    },
    contentRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      zIndex: 10,
    },
    label: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.textPrimary,
      fontFamily: typography.fontSans,
    },
    labelInverse: {
      color: colors.textInverse,
    },
  });
