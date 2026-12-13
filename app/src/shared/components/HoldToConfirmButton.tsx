import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  Vibration,
  View,
  ViewStyle,
} from 'react-native';
import { Check } from 'lucide-react-native';
import { ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { useThemedStyles } from '../theme/ThemeContext';
import { radii } from '../theme/radii';
import { typography } from '../theme/typography';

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
  const [isHolding, setIsHolding] = useState(false);
  const [isHalfway, setIsHalfway] = useState(false);
  const [btnWidth, setBtnWidth] = useState(0);
  const fillAnim = useRef(new Animated.Value(0)).current;
  const halfwayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdingRef = useRef(false);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;
  const useNativeDriver = Platform.OS !== 'web';

  const clearTimers = () => {
    if (halfwayTimerRef.current) {
      clearTimeout(halfwayTimerRef.current);
      halfwayTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      holdingRef.current = false;
      clearTimers();
      fillAnim.stopAnimation();
    };
  }, [fillAnim]);

  const startHold = () => {
    if (disabled || holdingRef.current) return;
    holdingRef.current = true;

    try {
      Vibration.vibrate(30);
    } catch {
      // Haptics fallback
    }

    setIsHolding(true);
    setIsHalfway(false);
    fillAnim.setValue(0);
    clearTimers();
    halfwayTimerRef.current = setTimeout(() => {
      if (!holdingRef.current) return;
      setIsHalfway(true);
      try {
        Vibration.vibrate(20);
      } catch {}
    }, Math.round(holdDurationMs * 0.5));

    Animated.timing(fillAnim, {
      toValue: 1,
      duration: holdDurationMs,
      easing: Easing.linear,
      useNativeDriver,
    }).start(({ finished }) => {
      if (!finished || !holdingRef.current) return;
      holdingRef.current = false;
      clearTimers();
      setIsHolding(false);
      setIsHalfway(false);
      fillAnim.setValue(0);
      try {
        Vibration.vibrate([0, 60, 40, 80]);
      } catch {}
      onConfirmRef.current();
    });
  };

  const endHold = () => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    clearTimers();
    setIsHolding(false);
    setIsHalfway(false);
    fillAnim.stopAnimation();
    fillAnim.setValue(0);
  };

  const resolvedLabel = translateText(isHolding && confirmingLabel ? confirmingLabel : label);
  // Translate from left edge while scaling on the UI thread (zero layout passes per frame).
  const fillTransform = btnWidth > 0
    ? [
        { translateX: -btnWidth / 2 },
        { scaleX: fillAnim },
        { translateX: btnWidth / 2 },
      ]
    : [{ scaleX: fillAnim }];

  return (
    <Pressable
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
          { width: '100%', transform: fillTransform },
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
    </Pressable>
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
