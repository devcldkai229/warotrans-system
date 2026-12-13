import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  DimensionValue,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  View,
  ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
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
  const [expanded, setExpanded] = useState(false);
  const [availableHeight, setAvailableHeight] = useState(0);
  const [iosKeepMounted, setIosKeepMounted] = useState(visible);
  const dragY = useRef(new Animated.Value(0)).current;
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const androidKeyboardInset = useAndroidKeyboardInset(visible);
  const useNativeDriver = Platform.OS !== 'web';

  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    if (visible) {
      setIosKeepMounted(true);
    }
  }, [visible]);

  useEffect(() => {
    if (visible) {
      closingRef.current = false;
      setExpanded(false);
      dragY.setValue(0);
    }
  }, [visible, dragY]);

  useEffect(() => {
    return () => {
      dragY.stopAnimation();
    };
  }, [dragY]);

  const pan = useMemo(() => {
    const snapBack = () => {
      Animated.spring(dragY, {
        toValue: 0,
        useNativeDriver,
        tension: 120,
        friction: 16,
      }).start();
    };

    return PanResponder.create({
      onMoveShouldSetPanResponder: (_, gesture) =>
        Math.abs(gesture.dy) > 6 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
      onPanResponderMove: (_, gesture) => {
        if (closingRef.current) return;
        if (gesture.dy >= 0) {
          dragY.setValue(dismissibleRef.current ? gesture.dy : Math.min(gesture.dy * 0.25, 28));
        } else {
          dragY.setValue(Math.max(gesture.dy * 0.25, -28));
        }
      },
      onPanResponderRelease: (_, gesture) => {
        if (closingRef.current) return;
        if (!expanded && (gesture.dy > 80 || gesture.vy > 0.65)) {
          if (!dismissibleRef.current) {
            snapBack();
            return;
          }
          closingRef.current = true;
          Animated.timing(dragY, {
            toValue: Math.max(availableHeight * 0.85, 360),
            duration: 180,
            useNativeDriver,
          }).start(() => {
            closingRef.current = false;
            onCloseRef.current();
          });
          return;
        }
        if (gesture.dy < -35 && !expanded) {
          setExpanded(true);
        } else if (gesture.dy > 35 && expanded) {
          setExpanded(false);
        }
        snapBack();
      },
      onPanResponderTerminate: () => {
        if (!closingRef.current) snapBack();
      },
    });
  }, [availableHeight, dragY, expanded, useNativeDriver]);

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

  if (!visible) {
    if (Platform.OS === 'ios' && iosKeepMounted) {
      return (
        <Modal
          visible={false}
          transparent
          animationType="slide"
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
      visible={visible}
      transparent
      statusBarTranslucent
      animationType="slide"
      onRequestClose={dismissible ? onClose : () => {}}
      onDismiss={() => {
        setIosKeepMounted(false);
        onDismiss?.();
      }}
    >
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
          <Pressable
            style={StyleSheet.absoluteFill}
            disabled={!dismissible}
            onPress={dismissible ? onClose : undefined}
            accessibilityRole="button"
            accessibilityLabel={`Dismiss ${accessibilityLabel}`}
          />
          <Animated.View
            accessibilityViewIsModal
            onAccessibilityEscape={dismissible ? onClose : undefined}
            style={[
              styles.sheet,
              floating && styles.sheetFloating,
              floating && WEB_FLOATING_GLASS_STYLE,
              heightStyle,
              { transform: [{ translateY: dragY }] },
              floating
                ? { marginBottom: floatingBottom, paddingBottom: 4 }
                : { paddingBottom: Math.max(insets.bottom, 16) },
            ]}
          >
            <View {...pan.panHandlers}>
              <Pressable
                onPress={() => setExpanded(value => !value)}
                accessibilityRole="button"
                accessibilityLabel={`${expanded ? 'Collapse' : 'Expand'} ${accessibilityLabel}`}
                accessibilityState={{ expanded }}
                style={styles.handleTarget}
              >
                <View style={styles.handle} />
              </Pressable>
            </View>
            {children}
          </Animated.View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors, _shadows: unknown, isDark: boolean) =>
  StyleSheet.create({
    keyboard: { flex: 1 },
    overlay: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'flex-end', alignItems: 'center' },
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
      backgroundColor: isDark ? 'rgba(21, 23, 28, 0.94)' : 'rgba(255, 255, 255, 0.95)',
      shadowOffset: { width: 0, height: 12 },
      shadowOpacity: isDark ? 0.55 : 0.18,
      shadowRadius: 28,
      elevation: 20,
    },
    handleTarget: { minHeight: 30, paddingTop: 8, paddingBottom: 6, alignItems: 'center', justifyContent: 'center' },
    handle: {
      width: 36,
      height: 5,
      borderRadius: 2.5,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(60, 60, 67, 0.28)',
    },
  });
