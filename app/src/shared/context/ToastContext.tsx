import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  ReactNode,
} from 'react';
import {
  Animated,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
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
  const [currentToast, setCurrentToast] = useState<ToastOptions | null>(null);
  const animValue = useRef(new Animated.Value(0)).current;
  const toastSeqRef = useRef(0);
  const isWeb = Platform.OS === 'web';

  const hideToast = (expectedSeq?: number) => {
    const targetSeq = expectedSeq ?? toastSeqRef.current;
    Animated.timing(animValue, {
      toValue: 0,
      duration: 180,
      useNativeDriver: !isWeb,
    }).start(({ finished }) => {
      if (finished && toastSeqRef.current === targetSeq) {
        setCurrentToast(null);
      }
    });
  };

  const showToast = (options: ToastOptions) => {
    toastSeqRef.current += 1;
    animValue.stopAnimation();
    setCurrentToast(options);
    animValue.setValue(0);
    Animated.timing(animValue, {
      toValue: 1,
      duration: 220,
      useNativeDriver: !isWeb,
    }).start();
  };

  useEffect(() => {
    toastListener = showToast;
    return () => {
      toastListener = null;
    };
  }, []);

  useEffect(() => {
    if (!currentToast) return;
    const seq = toastSeqRef.current;
    const duration = currentToast.duration ?? 3200;
    const timer = setTimeout(() => {
      hideToast(seq);
    }, duration);
    return () => clearTimeout(timer);
  }, [currentToast]);

  const info = (msg: string, desc?: string, opts?: ToastConfig | string) =>
    showToast(buildToastOptions('info', msg, desc, opts));
  const success = (msg: string, desc?: string, opts?: ToastConfig | string) =>
    showToast(buildToastOptions('success', msg, desc, opts));
  const warning = (msg: string, desc?: string, opts?: ToastConfig | string) =>
    showToast(buildToastOptions('warning', msg, desc, opts));
  const error = (msg: string, desc?: string, opts?: ToastConfig | string) =>
    showToast(buildToastOptions('error', msg, desc, opts));

  const translateY = animValue.interpolate({
    inputRange: [0, 1],
    outputRange: [-40, 0],
  });

  const opacity = animValue.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 1],
  });

  const toastType = currentToast?.type || 'info';

  return (
    <ToastContext.Provider value={{ showToast, hideToast, info, success, warning, error }}>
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
          <Animated.View
            style={[
              styles.toastCard,
              {
                opacity,
                transform: [{ translateY }],
              },
            ]}
          >
            <Pressable
              onPress={() => hideToast()}
              style={styles.toastPressable}
              accessibilityRole="alert"
              accessibilityLabel={translateText(currentToast.message)}
            >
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
      paddingHorizontal: 14,
      gap: 10,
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
