import { useFonts } from 'expo-font';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import React, { useEffect, useRef } from 'react';
import { ActivityIndicator, LogBox, Platform, StyleSheet, Text, View } from 'react-native';
import { BrandMark } from './src/shared/components/BrandMark';
import { t } from './src/shared/i18n';

const APP_FONTS = {
  'Inter-Regular': require('./assets/fonts/Inter-Regular.ttf'),
  'Inter-Medium': require('./assets/fonts/Inter-Medium.ttf'),
  'Inter-SemiBold': require('./assets/fonts/Inter-SemiBold.ttf'),
  'Inter-Bold': require('./assets/fonts/Inter-Bold.ttf'),
  'JetBrainsMono-Medium': require('./assets/fonts/JetBrainsMono-Medium.ttf'),
  'JetBrainsMono-SemiBold': require('./assets/fonts/JetBrainsMono-SemiBold.ttf'),
  'JetBrainsMono-Bold': require('./assets/fonts/JetBrainsMono-Bold.ttf'),
  'SpaceGrotesk-SemiBold': require('./assets/fonts/SpaceGrotesk-SemiBold.ttf'),
  'SpaceGrotesk-Bold': require('./assets/fonts/SpaceGrotesk-Bold.ttf'),
} as const;

if (Platform.OS !== 'web') {
  try {
    SplashScreen.setOptions({ duration: 220, fade: true });
  } catch {}
  void SplashScreen.preventAutoHideAsync().catch(() => {});
}

if (__DEV__) {
  LogBox.ignoreLogs([
    'props.pointerEvents is deprecated',
    'Animated: `useNativeDriver`',
    'componentWillReceiveProps has been renamed',
    // New Architecture: LayoutAnimation no longer needs the Android experimental flag.
    'setLayoutAnimationEnabledExperimental',
  ]);
}
import { Wifi } from 'lucide-react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useQueryClient } from '@tanstack/react-query';
import { installCrashGuard, markAppMounted, type ErrorUtilsLike } from './src/app/crashGuard';
import { AppErrorBoundary } from './src/app/ErrorBoundary';
import { RootErrorBoundary } from './src/app/RootErrorBoundary';
import { AppNavigator } from './src/app/navigation/AppNavigator';
import { NavigationProvider, useNavigation } from './src/app/navigation/NavigationContext';
import { QueryProvider } from './src/app/providers/QueryProvider';
import { AuthProvider, useAuth } from './src/features/auth/authContext';
import { AuthConnectionScreen } from './src/features/auth/AuthConnectionScreen';
import { toast, ToastProvider } from './src/shared/context/ToastContext';
import { RealtimeProvider } from './src/shared/realtime';
import { ThemeColors } from './src/shared/theme/colors';
import { SIMULATED_STATUS_BAR } from './src/shared/theme/layout';
import { LanguageProvider } from './src/shared/i18n/LanguageContext';
import { ThemeProvider, useTheme, useThemedStyles } from './src/shared/theme/ThemeContext';
import { typography } from './src/shared/theme/typography';

let lastErrorToastAt = 0;
if (Platform.OS !== 'web') {
  installCrashGuard((globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils, {
    dev: __DEV__,
    onError: () => {
      if (Date.now() - lastErrorToastAt < 10_000) return;
      lastErrorToastAt = Date.now();
      toast.error(t('That did not work. Please try again.'));
    },
  });
}

function NavigatorErrorBoundary({ children }: { children: React.ReactNode }) {
  const { currentScreen, switchTab } = useNavigation();
  const queryClient = useQueryClient();
  return (
    <AppErrorBoundary
      resetKey={currentScreen}
      onReset={() => {
        switchTab('home');
        void queryClient.invalidateQueries();
      }}
    >
      {children}
    </AppErrorBoundary>
  );
}

function AuthenticatedShell({ fontsReady }: { fontsReady: boolean }) {
  const { colors } = useTheme();
  const { session, isLoading, connectionError, retrySession, logout } = useAuth();
  const splashHiddenRef = useRef(false);

  const hideNativeSplash = () => {
    if (Platform.OS === 'web' || splashHiddenRef.current) return;
    splashHiddenRef.current = true;
    void SplashScreen.hideAsync().catch(() => {});
  };

  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (!isLoading && fontsReady) {
      hideNativeSplash();
      return;
    }
    // Cap splash hold at 1.8s so slow network verification transitions smoothly into the branded connecting state.
    const timer = setTimeout(hideNativeSplash, 1800);
    return () => clearTimeout(timer);
  }, [isLoading, fontsReady]);

  if (connectionError) return <AuthConnectionScreen message={connectionError} loading={isLoading} onRetry={retrySession} onSignOut={logout} />;
  // Checking the saved session: branded calm fallback instead of a bare spinner if server check exceeds splash hold.
  if (isLoading) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, backgroundColor: colors.background }}>
        <BrandMark size={64} />
        <View style={{ alignItems: 'center', gap: 8 }}>
          <Text style={[{ fontSize: 20, letterSpacing: -0.5, color: colors.textPrimary }, typography.displayBold]}>
            WaroTrans
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <ActivityIndicator size="small" color={colors.textSecondary} />
            <Text style={[{ fontSize: 13.5, color: colors.textSecondary }, typography.sansRegular]}>
              {t('Connecting to the server…')}
            </Text>
          </View>
        </View>
      </View>
    );
  }
  const hardwareBackEnabled = Boolean(session && !session.mustChangePassword);
  return (
    <NavigationProvider key={session?.id || 'signed-out'} hardwareBackEnabled={hardwareBackEnabled}>
      <RealtimeProvider enabled={hardwareBackEnabled}>
        <NavigatorErrorBoundary>
          <AppNavigator />
        </NavigatorErrorBoundary>
      </RealtimeProvider>
    </NavigationProvider>
  );
}

export default function App() {
  useEffect(markAppMounted, []);
  return (
    <RootErrorBoundary>
      <LanguageProvider>
        <ThemeProvider>
          <ThemedAppShell />
        </ThemeProvider>
      </LanguageProvider>
    </RootErrorBoundary>
  );
}

function ThemedAppShell() {
  const { colors, isDark } = useTheme();
  const styles = useThemedStyles(createStyles);
  const [fontsLoaded, fontError] = useFonts(APP_FONTS);
  const fontsReady = fontsLoaded || Boolean(fontError);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    void SystemUI.setBackgroundColorAsync(colors.background).catch(() => {});
  }, [colors.background]);

  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      const updateScale = () => {
        const availableHeight = window.innerHeight - 32;
        const availableWidth = window.innerWidth - 32;
        const scaleH = availableHeight / 844;
        const scaleW = availableWidth / 390;
        const scale = Math.min(1, Math.max(0.4, Math.min(scaleH, scaleW)));
        document.documentElement.style.setProperty('--phone-scale', scale.toFixed(4));
      };
      updateScale();
      window.addEventListener('resize', updateScale);

      const fontId = 'warotrans-google-fonts';
      if (!document.getElementById(fontId)) {
        const link = document.createElement('link');
        link.id = fontId;
        link.rel = 'stylesheet';
        link.href =
          'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&family=JetBrains+Mono:wght@500;600;700;800;900&display=swap';
        document.head.appendChild(link);
      }

      const styleId = 'warotrans-global-styles';
      if (!document.getElementById(styleId)) {
        const style = document.createElement('style');
        style.id = styleId;
        style.innerHTML = `
          *, *:before, *:after {
            -webkit-tap-highlight-color: transparent !important;
            -webkit-font-smoothing: antialiased !important;
            -moz-osx-font-smoothing: grayscale !important;
          }
          /* Hide desktop scrollbars cleanly across all browsers */
          ::-webkit-scrollbar {
            display: none !important;
            width: 0 !important;
            height: 0 !important;
          }
          * {
            scrollbar-width: none !important;
            -ms-overflow-style: none !important;
          }
          input, textarea {
            -webkit-user-select: text !important;
            user-select: text !important;
          }
          html, body, #root {
            /* Baseline family. Roughly 246 style blocks across the app declare
               fontWeight without fontFamily; on native those resolve to the
               system face, but on web they inherited the browser default
               (serif) and got a synthesised faux-bold that looked far thinner
               than the native build. Inter is loaded above with real weights
               400-900, so this makes those styles render consistently. */
            font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif !important;
            -webkit-font-smoothing: antialiased !important;
            -moz-osx-font-smoothing: grayscale !important;
            text-rendering: optimizeLegibility !important;
          }
          code, pre, kbd, samp {
            font-family: 'JetBrains Mono', Menlo, 'SF Mono', Consolas, 'Roboto Mono', monospace !important;
          }
          :focus-visible:not(input):not(textarea) {
            outline: 2px solid rgba(50, 121, 249, 0.65) !important;
            outline-offset: 2px;
          }
          input:focus, textarea:focus, input:focus-visible, textarea:focus-visible {
            outline: none !important;
            box-shadow: none !important;
          }
          button, [role="button"], a {
            cursor: pointer !important;
          }
          button, [role="button"], a, input, select, textarea {
            -webkit-tap-highlight-color: transparent !important;
          }
          @keyframes ping {
            75%, 100% {
              transform: scale(2.2);
              opacity: 0;
            }
          }
          @keyframes pulse {
            50% {
              opacity: .4;
            }
          }
          .animate-ping {
            animation: ping 1.2s cubic-bezier(0, 0, 0.2, 1) infinite !important;
          }
          .animate-pulse {
            animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite !important;
          }
          html, body {
            height: 100% !important;
            width: 100% !important;
            margin: 0 !important;
            padding: 0 !important;
            background-color: #090d16 !important;
            overflow: hidden !important;
          }
          #root {
            height: 100% !important;
            width: 100% !important;
            display: flex !important;
            background-color: #090d16 !important;
            overflow: hidden !important;
          }
          body {
            background-color: #090d16 !important;
          }
          #web-root-container, .web-root-container {
            background-color: #090d16 !important;
            padding: 0 !important;
            height: 100vh !important;
            height: 100dvh !important;
            width: 100vw !important;
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            box-sizing: border-box !important;
            overflow: hidden !important;
          }
          #web-phone-frame, .web-phone-frame {
            width: 390px !important;
            height: 844px !important;
            min-width: 390px !important;
            max-width: 390px !important;
            min-height: 844px !important;
            max-height: 844px !important;
            transform: scale(var(--phone-scale, 1)) !important;
            transform-origin: center center !important;
            backface-visibility: hidden !important;
            -webkit-backface-visibility: hidden !important;
            transform-style: preserve-3d !important;
            border-radius: 46px !important;
            border: 2px solid #334155 !important;
            box-shadow: 0 25px 70px rgba(0, 0, 0, 0.9), 0 0 0 1px rgba(255, 255, 255, 0.08), 0 0 50px rgba(0, 92, 209, 0.15) !important;
            overflow: hidden !important;
            position: relative !important;
            flex-shrink: 0 !important;
          }
          @media (max-width: 500px) {
            #web-root-container, .web-root-container {
              padding: 0 !important;
            }
            #web-phone-frame, .web-phone-frame {
              width: 100vw !important;
              max-width: 100vw !important;
              min-width: 100vw !important;
              height: 100vh !important;
              height: 100dvh !important;
              max-height: 100vh !important;
              max-height: 100dvh !important;
              min-height: 100vh !important;
              min-height: 100dvh !important;
              transform: none !important;
              border: none !important;
              border-radius: 0 !important;
              box-shadow: none !important;
            }
          }
          body > div:not(#root) > div:has([aria-modal="true"]),
          div[class*="r-position-1xcajam"][class*="r-zIndex-sfbmgh"] {
            position: fixed !important;
            top: 50% !important;
            bottom: auto !important;
            left: 50% !important;
            right: auto !important;
            transform: translate(-50%, -50%) scale(var(--phone-scale, 1)) !important;
            transform-origin: center center !important;
            width: 390px !important;
            height: 844px !important;
            min-width: 390px !important;
            max-width: 390px !important;
            min-height: 844px !important;
            max-height: 844px !important;
            border-radius: 46px !important;
            overflow: hidden !important;
            border: none !important;
            box-shadow: none !important;
            pointer-events: auto !important;
          }
          @media (max-width: 500px) {
            #web-status-bar, .web-status-bar {
              display: none !important;
            }
            body > div:not(#root) > div:has([aria-modal="true"]),
            div[class*="r-position-1xcajam"][class*="r-zIndex-sfbmgh"] {
              width: 100vw !important;
              max-width: 100vw !important;
              min-width: 100vw !important;
              height: 100vh !important;
              height: 100dvh !important;
              max-height: 100vh !important;
              max-height: 100dvh !important;
              min-height: 100vh !important;
              min-height: 100dvh !important;
              left: 0 !important;
              top: 0 !important;
              transform: none !important;
              border-radius: 0 !important;
              border: none !important;
            }
          }
        `;
        document.head.appendChild(style);
      }

      return () => {
        window.removeEventListener('resize', updateScale);
      };
    }
  }, []);

  // SafeAreaProvider must sit above every screen that reads insets via
  // `useTopInset()`. It is applied here — at the single definition of
  // `content` — so BOTH the web phone-frame branch and the native branch get
  // it. Wrapping only the final `return` leaves the web path without a
  // provider, which makes `useSafeAreaInsets()` throw at render time.
  // The inner root stays a plain View (no SafeAreaView) so the app never
  // letterboxes; each screen opts into the inset it needs.
  const content = (
    <SafeAreaProvider>
      <QueryProvider>
        <GestureHandlerRootView style={styles.appContainer}>
          <StatusBar style={isDark ? 'light' : 'dark'} />
          <ToastProvider>
            <AppErrorBoundary>
              <AuthProvider>
                <AuthenticatedShell fontsReady={fontsReady} />
              </AuthProvider>
            </AppErrorBoundary>
          </ToastProvider>
        </GestureHandlerRootView>
      </QueryProvider>
    </SafeAreaProvider>
  );

  if (Platform.OS === 'web') {
    return (
      <View
        style={styles.webRoot}
        nativeID="web-root-container"
        {...({ className: 'web-root-container' } as any)}
      >
        <View
          style={styles.webFrame}
          nativeID="web-phone-frame"
          {...({ className: 'web-phone-frame' } as any)}
        >
          {/* Subtle iOS Status Bar (Clean Header Surface) */}
          <View
            style={styles.webStatusBar}
            nativeID="web-status-bar"
            {...({ className: 'web-status-bar' } as any)}
          >
            <Text style={styles.webStatusTime}>9:41</Text>
            <View style={styles.webStatusIcons}>
              <View style={styles.webSignal}>
                <View style={[styles.webSignalBar, { height: 3.5 }]} />
                <View style={[styles.webSignalBar, { height: 5.5 }]} />
                <View style={[styles.webSignalBar, { height: 7.5 }]} />
                <View style={[styles.webSignalBar, { height: 9.5 }]} />
              </View>
              <Wifi size={13} color={colors.textPrimary} strokeWidth={2.4} />
              <View style={styles.webBattery}>
                <View style={styles.webBatteryBody}>
                  <View style={styles.webBatteryFill} />
                </View>
                <View style={styles.webBatteryCap} />
              </View>
            </View>
          </View>

          {content}
        </View>
      </View>
    );
  }

  return content;
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    webRoot: {
      flex: 1,
      backgroundColor: '#090d16',
      alignItems: 'center',
      justifyContent: 'center',
      width: '100%',
      height: '100%',
    },
    webFrame: {
      width: '100%',
      height: '100%',
      backgroundColor: colors.background,
      overflow: 'hidden',
      position: 'relative',
    },
    appContainer: {
      flex: 1,
      backgroundColor: colors.background,
      position: 'relative',
    },
    webStatusBar: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: SIMULATED_STATUS_BAR,
      zIndex: 9999,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 24,
      pointerEvents: 'none',
    },
    webStatusTime: {
      fontSize: 13,
      color: colors.textPrimary,
      ...typography.sansBold,
      letterSpacing: -0.2,
      paddingTop: 1,
    },
    webStatusIcons: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingTop: 1,
    },
    webSignal: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: 1.5,
      height: 10,
      marginRight: 1,
    },
    webSignalBar: {
      width: 2.8,
      backgroundColor: colors.textPrimary,
      borderRadius: 0.75,
    },
    webBattery: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    webBatteryBody: {
      width: 20,
      height: 11,
      borderRadius: 3.5,
      borderWidth: 1.5,
      borderColor: colors.textPrimary,
      padding: 1.2,
      justifyContent: 'center',
    },
    webBatteryFill: {
      width: '75%',
      height: '100%',
      borderRadius: 1,
      backgroundColor: colors.textPrimary,
    },
    webBatteryCap: {
      width: 1.5,
      height: 4,
      borderTopRightRadius: 1,
      borderBottomRightRadius: 1,
      backgroundColor: colors.textPrimary,
      marginLeft: 1,
    },
  });
