import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  ReactNode,
} from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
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
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  Info,
  MapPin,
} from 'lucide-react-native';
import { ThemeColors } from '../theme/colors';
import { translateText } from '../i18n';
import { useThemedStyles } from '../theme/ThemeContext';
import { typography } from '../theme/typography';
import {
  EASE_OUT,
  SPRING_SHEET,
  TIMING_EXIT,
  useReducedMotionPreference,
} from '../motion';

export type ToastType = 'info' | 'success' | 'warning' | 'error';

export interface ToastConfig {
  icon?: string | ReactNode;
  duration?: number;
}

export interface ToastOptions {
  type?: ToastType;
  message: string;
  description?: string;
  duration?: number;
  icon?: string | ReactNode;
}

interface ToastContextType {
  showToast: (options: ToastOptions) => void;
  hideToast: () => void;
  info: (message: string, description?: string, options?: ToastConfig | string) => void;
  success: (message: string, description?: string, options?: ToastConfig | string) => void;
  warning: (message: string, description?: string, options?: ToastConfig | string) => void;
  error: (message: string, description?: string, options?: ToastConfig | string) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

type ToastListener = (options: ToastOptions) => void;
let toastListener: ToastListener | null = null;

const buildToastOptions = (
  type: ToastType,
  message: string,
  description?: string,
  options?: ToastConfig | string
): ToastOptions => {
  if (typeof options === 'string') {
    return { type, message, description, icon: options };
  }
  return { type, message, description, ...options };
};

export const toast = {
  info: (message: string, description?: string, options?: ToastConfig | string) => {
    toastListener?.(buildToastOptions('info', message, description, options));
  },
  success: (message: string, description?: string, options?: ToastConfig | string) => {
    toastListener?.(buildToastOptions('success', message, description, options));
  },
  warning: (message: string, description?: string, options?: ToastConfig | string) => {
    toastListener?.(buildToastOptions('warning', message, description, options));
  },
  error: (message: string, description?: string, options?: ToastConfig | string) => {
    toastListener?.(buildToastOptions('error', message, description, options));
  },
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const { styles, colors } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotionPreference();
  const [currentToast, setCurrentToast] = useState<ToastOptions | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const toastSeqRef = useRef(0);
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const enterOpacity = useSharedValue(0);
  const enterY = useSharedValue(-24);
  const enterScale = useSharedValue(0.96);
  const dragY = useSharedValue(0);
  const dragOpacity = useSharedValue(1);
  const seqShared = useSharedValue(0);

  const finishHide = useCallback((targetSeq: number) => {
    setIsDragging(false);
    if (toastSeqRef.current === targetSeq) {
      setCurrentToast(null);
    }
  }, []);

  const hideToast = useCallback(
    (expectedSeq?: number) => {
      const targetSeq = expectedSeq ?? toastSeqRef.current;
      if (targetSeq !== toastSeqRef.current) return;
      cancelAnimation(enterOpacity);
      cancelAnimation(enterY);
      cancelAnimation(enterScale);
      cancelAnimation(dragY);
      cancelAnimation(dragOpacity);

      if (reducedMotionRef.current) {
        enterOpacity.value = withTiming(0, { duration: 100 }, (finished) => {
          if (finished) {
            scheduleOnRN(finishHide, targetSeq);
          }
        });
        return;
      }

      enterY.value = withTiming(-18, TIMING_EXIT);
      enterScale.value = withTiming(0.97, TIMING_EXIT);
      enterOpacity.value = withTiming(0, TIMING_EXIT, (finished) => {
        if (finished) {
          scheduleOnRN(finishHide, targetSeq);
        }
      });
    },
    [dragOpacity, dragY, enterOpacity, enterScale, enterY, finishHide],
  );

  const showToast = useCallback(
    (options: ToastOptions) => {
      const nextSeq = toastSeqRef.current + 1;
      toastSeqRef.current = nextSeq;
      seqShared.value = nextSeq;
      setIsDragging(false);

      cancelAnimation(enterOpacity);
      cancelAnimation(enterY);
      cancelAnimation(enterScale);
      cancelAnimation(dragY);
      cancelAnimation(dragOpacity);

      dragY.value = 0;
      dragOpacity.value = 1;
      setCurrentToast(options);

      if (reducedMotionRef.current) {
        enterY.value = 0;
        enterScale.value = 1;
        enterOpacity.value = 0;
        enterOpacity.value = withTiming(1, { duration: 120 });
        return;
      }

      enterOpacity.value = 0;
      enterY.value = -24;
      enterScale.value = 0.96;
      enterOpacity.value = withTiming(1, { duration: 180, easing: EASE_OUT });
      enterY.value = withSpring(0, SPRING_SHEET);
      enterScale.value = withSpring(1, SPRING_SHEET);
    },
    [dragOpacity, dragY, enterOpacity, enterScale, enterY, seqShared],
  );

  useEffect(() => {
    toastListener = showToast;
    return () => {
      if (toastListener === showToast) {
        toastListener = null;
      }
    };
  }, [showToast]);

  useEffect(() => {
    if (!currentToast || isDragging) return;
    const seq = toastSeqRef.current;
    const duration = currentToast.duration ?? 3200;
    const timer = setTimeout(() => {
      hideToast(seq);
    }, duration);
    return () => clearTimeout(timer);
  }, [currentToast, isDragging, hideToast]);

  const info = useCallback(
    (msg: string, desc?: string, opts?: ToastConfig | string) =>
      showToast(buildToastOptions('info', msg, desc, opts)),
    [showToast],
  );
  const success = useCallback(
    (msg: string, desc?: string, opts?: ToastConfig | string) =>
      showToast(buildToastOptions('success', msg, desc, opts)),
    [showToast],
  );
  const warning = useCallback(
    (msg: string, desc?: string, opts?: ToastConfig | string) =>
      showToast(buildToastOptions('warning', msg, desc, opts)),
    [showToast],
  );
  const error = useCallback(
    (msg: string, desc?: string, opts?: ToastConfig | string) =>
      showToast(buildToastOptions('error', msg, desc, opts)),
    [showToast],
  );

  const swipeGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-6, 12])
        .onStart(() => {
          scheduleOnRN(setIsDragging, true);
        })
        .onUpdate((event) => {
          if (event.translationY < 0) {
            dragY.value = event.translationY;
            dragOpacity.value = Math.max(0.25, 1 + event.translationY / 72);
          } else {
            dragY.value = Math.min(10, event.translationY * 0.16);
            dragOpacity.value = 1;
          }
        })
        .onEnd((event) => {
          const activeSeq = seqShared.value;
          if (event.translationY < -24 || event.velocityY < -420) {
            dragY.value = withTiming(-56, TIMING_EXIT);
            dragOpacity.value = withTiming(0, TIMING_EXIT, (finished) => {
              if (finished) {
                scheduleOnRN(finishHide, activeSeq);
              }
            });
          } else {
            dragY.value = withSpring(0, SPRING_SHEET);
            dragOpacity.value = withTiming(1, { duration: 140, easing: EASE_OUT });
            scheduleOnRN(setIsDragging, false);
          }
        })
        .onFinalize((_, successFlag) => {
          if (!successFlag) {
            dragY.value = withSpring(0, SPRING_SHEET);
            dragOpacity.value = withTiming(1, { duration: 140, easing: EASE_OUT });
            scheduleOnRN(setIsDragging, false);
          }
        }),
    [dragOpacity, dragY, finishHide, seqShared],
  );

  const animatedCardStyle = useAnimatedStyle(
    () => ({
      opacity: enterOpacity.value * dragOpacity.value,
      transform: [
        { translateY: enterY.value + dragY.value },
        { scale: enterScale.value },
      ],
    }),
    Platform.OS === 'web' ? [enterOpacity, dragOpacity, enterY, dragY, enterScale] : undefined,
  );

  const toastType = currentToast?.type || 'info';
  const accentColor =
    toastType === 'success'
      ? colors.success
      : toastType === 'warning'
        ? colors.warning
        : toastType === 'error'
          ? colors.danger
          : colors.primary;

  const contextValue = useMemo(
    () => ({ showToast, hideToast, info, success, warning, error }),
    [showToast, hideToast, info, success, warning, error],
  );

  return (
    <ToastContext.Provider value={contextValue}>
      {children}

      {/* Floating Sonner-Style Toast Banner */}
      {currentToast && (
        <View
          style={[
            styles.toastContainer,
            { top: Platform.OS === 'web' ? 54 : Math.max(insets.top, 12) + 8 },
          ]}
          pointerEvents="box-none"
          accessibilityLiveRegion="polite"
        >
          <GestureDetector gesture={swipeGesture}>
            <Animated.View style={[styles.toastCard, animatedCardStyle]}>
              <Pressable
                onPress={() => hideToast()}
                style={styles.toastPressable}
                accessibilityRole="alert"
                accessibilityLabel={translateText(currentToast.message)}
              >
                <View style={[styles.accentBar, { backgroundColor: accentColor }]} />
                <View style={styles.iconCol}>
                  {currentToast.icon ? (
                    typeof currentToast.icon === 'string' &&
                    (currentToast.icon === 'pin' || currentToast.icon === '📍') ? (
                      <MapPin size={16} color={colors.primary} />
                    ) : typeof currentToast.icon === 'string' ? (
                      <Text style={{ fontSize: 15 }}>{currentToast.icon}</Text>
                    ) : (
                      currentToast.icon
                    )
                  ) : (
                    <>
                      {toastType === 'info' && <Info size={16} color={colors.textPrimary} />}
                      {toastType === 'success' && <CheckCircle2 size={16} color={colors.success} />}
                      {toastType === 'warning' && <AlertTriangle size={16} color={colors.warning} />}
                      {toastType === 'error' && <AlertOctagon size={16} color={colors.danger} />}
                    </>
                  )}
                </View>

                <View style={styles.textCol}>
                  <Text style={styles.toastMessage} numberOfLines={2}>
                    {translateText(currentToast.message)}
                  </Text>
                  {currentToast.description ? (
                    <Text style={styles.toastDesc} numberOfLines={2}>
                      {translateText(currentToast.description)}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            </Animated.View>
          </GestureDetector>
        </View>
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}

const createStyles = (colors: ThemeColors, _shadows: unknown, isDark: boolean) =>
  StyleSheet.create({
    toastContainer: {
      position: 'absolute',
      top: Platform.select({ android: 14, default: 54 }),
      left: 0,
      right: 0,
      zIndex: 999999,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 16,
      elevation: 999999,
    },
    toastCard: {
      width: '100%',
      maxWidth: 420,
      backgroundColor: colors.surface,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.borderStrong,
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: isDark ? 0.45 : 0.12,
      shadowRadius: 22,
      elevation: 12,
    },
    toastPressable: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: 11,
      paddingLeft: 10,
      paddingRight: 14,
      gap: 10,
    },
    accentBar: {
      width: 3,
      alignSelf: 'stretch',
      minHeight: 20,
      borderRadius: 2,
    },
    iconCol: {
      alignItems: 'center',
      justifyContent: 'center',
    },
    textCol: {
      flex: 1,
    },
    toastMessage: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.textPrimary,
      fontFamily: typography.fontSans,
    },
    toastDesc: {
      fontSize: 12,
      lineHeight: 16,
      fontWeight: '500',
      color: colors.textSecondary,
      fontFamily: typography.fontSans,
      marginTop: 2,
    },
  });
