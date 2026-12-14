import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, View, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useAuth } from '../../features/auth/authContext';
import { ChangePasswordScreen } from '../../features/auth/ChangePasswordScreen';
import { LoginScreen } from '../../features/auth/LoginScreen';
import { HomeScreen } from '../../features/home/HomeScreen';
import { CreateContainerScreen } from '../../features/inventory/CreateContainerScreen';
import { StockVouchersScreen } from '../../features/inventory/StockVouchersScreen';
import { CreateStockVoucherScreen } from '../../features/inventory/CreateStockVoucherScreen';
import { StockVoucherDetailScreen } from '../../features/inventory/StockVoucherDetailScreen';
import { ContainerDetailScreen } from '../../features/inventory/ContainerDetailScreen';
import { InventoryLookupScreen } from '../../features/inventory/InventoryLookupScreen';
import { JobDetailScreen } from '../../features/jobs/JobDetailScreen';
import { JobsScreen } from '../../features/jobs/JobsScreen';
import { JobLiveMapScreen } from '../../features/monitoring/JobLiveMapScreen';
import { OfflineBannerHUD } from '../../features/monitoring/OfflineBannerHUD';
import { ManualDriveScreen } from '../../features/fleet/ManualDriveScreen';
import { BlockPathHazardScreen } from '../../features/safety/BlockPathHazardScreen';
import { FleetRecallScreen } from '../../features/safety/FleetRecallScreen';
import { PayloadRecoveryScreen } from '../../features/safety/PayloadRecoveryScreen';
import { TransportComposerScreen } from '../../features/transport/TransportComposerScreen';
import { TransportHistoryScreen } from '../../features/transport/TransportHistoryScreen';
import { TransportRequestDetailScreen } from '../../features/transport/TransportRequestDetailScreen';
import { TransportScreen } from '../../features/transport/TransportScreen';
import { AppHeader } from '../shell/AppHeader';
import { RealtimeStatusBanner } from '../shell/RealtimeStatusBanner';
import { ScanScreen } from '../../features/scan/ScanScreen';
import { EASE_OUT, useReducedMotionPreference } from '../../shared/motion';
import { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { UserSession } from '../../shared/types/contracts';
import { BottomTabBar } from './BottomTabBar';
import {
  AppScreen,
  isMainTabScreen,
  MainTab,
  TransitionKind,
  useNavigation,
} from './NavigationContext';

const WEB_HIDDEN_STYLE: ViewStyle | null =
  Platform.OS === 'web' ? ({ visibility: 'hidden' } as unknown as ViewStyle) : null;

function subScreenKey(screen: AppScreen, params: Record<string, any>): string {
  switch (screen) {
    case 'job_detail':
    case 'job_monitoring':
    case 'payload_recovery':
    case 'live_map':
      return `${screen}:${params?.jobId ?? ''}`;
    case 'transport_detail':
      return `${screen}:${params?.requestId ?? ''}`;
    case 'stock_voucher_detail':
      return `${screen}:${params?.voucherId ?? ''}`;
    case 'container_detail':
      return `${screen}:${params?.containerId ?? params?.barcode ?? ''}`;
    case 'manual_drive':
      return `${screen}:${params?.robotId ?? ''}`;
    default:
      return screen;
  }
}

function AnimatedTabLayer({
  isVisible,
  reducedMotion,
  baseStyle,
  visibleStyle,
  hiddenStyle,
  children,
}: {
  isVisible: boolean;
  reducedMotion: boolean;
  baseStyle: ViewStyle;
  visibleStyle: ViewStyle;
  hiddenStyle: ViewStyle;
  children: React.ReactNode;
}) {
  const opacity = useSharedValue(isVisible ? 1 : 0);
  const [settledHidden, setSettledHidden] = useState(!isVisible);
  const visibleRef = useRef(isVisible);
  visibleRef.current = isVisible;

  const markHiddenIfInactive = useCallback(() => {
    if (!visibleRef.current) {
      setSettledHidden(true);
    }
  }, []);

  useEffect(() => {
    cancelAnimation(opacity);
    if (isVisible) {
      setSettledHidden(false);
      opacity.value = withTiming(1, {
        duration: reducedMotion ? 90 : 150,
        easing: EASE_OUT,
      });
    } else {
      opacity.value = withTiming(
        0,
        {
          duration: reducedMotion ? 80 : 130,
          easing: EASE_OUT,
        },
        (finished) => {
          if (finished) {
            scheduleOnRN(markHiddenIfInactive);
          }
        },
      );
    }
  }, [isVisible, reducedMotion, opacity, markHiddenIfInactive]);

  const animatedStyle = useAnimatedStyle(
    () => ({ opacity: opacity.value }),
    Platform.OS === 'web' ? [opacity] : undefined,
  );

  return (
    <Animated.View
      pointerEvents={isVisible ? 'auto' : 'none'}
      accessibilityElementsHidden={!isVisible}
      importantForAccessibility={isVisible ? 'yes' : 'no-hide-descendants'}
      style={[
        baseStyle,
        isVisible ? visibleStyle : hiddenStyle,
        animatedStyle,
        !isVisible && settledHidden && WEB_HIDDEN_STYLE,
      ]}
    >
      {children}
    </Animated.View>
  );
}

function AnimatedSubScreen({
  screen,
  transitionKind,
  reducedMotion,
  style,
  children,
}: {
  screen: AppScreen;
  transitionKind: TransitionKind;
  reducedMotion: boolean;
  style: ViewStyle;
  children: React.ReactNode;
}) {
  const fadeOnly =
    reducedMotion ||
    screen === 'scanner' ||
    screen === 'scanner_hud' ||
    screen === 'offline_hud';
  const initialKindRef = useRef(transitionKind);
  const initialOffset = fadeOnly ? 0 : initialKindRef.current === 'pop' ? -16 : 24;
  const duration = fadeOnly ? 120 : initialKindRef.current === 'pop' ? 170 : 200;

  const opacity = useSharedValue(0);
  const translateX = useSharedValue(initialOffset);

  useEffect(() => {
    opacity.value = withTiming(1, { duration, easing: EASE_OUT });
    if (initialOffset !== 0) {
      translateX.value = withTiming(0, { duration, easing: EASE_OUT });
    }
  }, [duration, initialOffset, opacity, translateX]);

  const animatedStyle = useAnimatedStyle(
    () => ({
      opacity: opacity.value,
      transform: [{ translateX: translateX.value }],
    }),
    Platform.OS === 'web' ? [opacity, translateX] : undefined,
  );

  return <Animated.View style={[style, animatedStyle]}>{children}</Animated.View>;
}

function renderMainTab(tab: MainTab, isFocused: boolean) {
  switch (tab) {
    case 'home':
      return <HomeScreen isFocused={isFocused} />;
    case 'jobs':
      return <JobsScreen isFocused={isFocused} />;
    case 'transport':
      return <TransportScreen />;
  }
}

function AuthenticatedShell({
  session,
  onLogout,
}: {
  session: UserSession;
  onLogout: () => void;
}) {
  const { currentScreen, params, transitionKind } = useNavigation();
  const styles = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const isMainTab = isMainTabScreen(currentScreen);

  const [visitedTabs, setVisitedTabs] = useState<MainTab[]>(() =>
    isMainTabScreen(currentScreen) ? [currentScreen] : [],
  );

  useEffect(() => {
    if (!isMainTabScreen(currentScreen)) return;
    setVisitedTabs((prev) => (prev.includes(currentScreen) ? prev : [...prev, currentScreen]));
  }, [currentScreen]);

  const renderSubScreen = () => {
    switch (currentScreen) {
      case 'stock_vouchers':
        return <StockVouchersScreen />;
      case 'stock_voucher_create':
        return <CreateStockVoucherScreen />;
      case 'stock_voucher_detail':
        return <StockVoucherDetailScreen />;
      case 'container_detail':
        return <ContainerDetailScreen />;
      case 'job_detail':
      case 'job_monitoring':
        return <JobDetailScreen />;
      case 'transport_create':
      case 'replenishment':
      case 'point_to_point':
        return <TransportComposerScreen />;
      case 'create_container':
        return <CreateContainerScreen />;
      case 'inventory_lookup':
        return <InventoryLookupScreen />;
      case 'live_map':
        return <JobLiveMapScreen />;
      case 'manual_drive':
        return <ManualDriveScreen />;
      case 'payload_recovery':
        return <PayloadRecoveryScreen />;
      case 'fleet_recall':
        return <FleetRecallScreen />;
      case 'block_path':
        return <BlockPathHazardScreen />;
      case 'transport_history':
        return <TransportHistoryScreen />;
      case 'transport_detail':
        return <TransportRequestDetailScreen />;
      case 'offline_hud':
        return <OfflineBannerHUD />;
      case 'scanner':
      case 'scanner_hud':
        return <ScanScreen />;
      case 'change_password':
        return <ChangePasswordScreen />;
      default:
        return null;
    }
  };

  return (
    <View style={styles.root}>
      {isMainTab && (
        <AppHeader
          title={currentScreen === 'jobs' ? 'Jobs' : currentScreen === 'transport' ? 'Transport' : undefined}
          eyebrow={currentScreen === 'jobs' ? 'Operations' : currentScreen === 'transport' ? 'Dispatch Hub' : undefined}
          operatorName={session.fullName}
          operatorRole={session.role === 'ADMIN' ? 'Admin' : session.role === 'TECHNICIAN' ? 'Technician' : 'Staff'}
          initials={session.avatarInitials}
          onLogout={onLogout}
          initialOpen={
            params?.modal === 'account'
              ? 'account'
              : params?.modal === 'notifications'
                ? 'notifications'
                : undefined
          }
        />
      )}

      {isMainTab && <RealtimeStatusBanner mode="bar" />}

      <View style={styles.content}>
        {visitedTabs.map((tab) => {
          const isVisible = isMainTab && currentScreen === tab;
          return (
            <AnimatedTabLayer
              key={tab}
              isVisible={isVisible}
              reducedMotion={reducedMotion}
              baseStyle={styles.tabLayer}
              visibleStyle={styles.tabLayerVisible}
              hiddenStyle={styles.tabLayerHidden}
            >
              {renderMainTab(tab, isVisible)}
            </AnimatedTabLayer>
          );
        })}

        {!isMainTab && (
          <AnimatedSubScreen
            key={subScreenKey(currentScreen, params)}
            screen={currentScreen}
            transitionKind={transitionKind}
            reducedMotion={reducedMotion}
            style={styles.subScreenLayer}
          >
            {renderSubScreen()}
          </AnimatedSubScreen>
        )}
      </View>

      {!isMainTab &&
        currentScreen !== 'offline_hud' &&
        currentScreen !== 'scanner' &&
        currentScreen !== 'scanner_hud' && <RealtimeStatusBanner mode="footer" />}

      {isMainTab && <BottomTabBar />}
    </View>
  );
}

export function AppNavigator() {
  const { session, isAuthenticated, logout } = useAuth();

  if (!isAuthenticated || !session) {
    return <LoginScreen />;
  }

  // A temporary password opens nothing else (the API answers password_change_required everywhere).
  if (session.mustChangePassword) {
    return <ChangePasswordScreen forced />;
  }

  return <AuthenticatedShell key={session.id} session={session} onLogout={logout} />;
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.background,
      position: 'relative',
      overflow: 'hidden',
    },
    content: {
      flex: 1,
      position: 'relative',
      overflow: 'hidden',
      zIndex: 1,
    },
    tabLayer: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    },
    tabLayerVisible: {
      zIndex: 1,
    },
    tabLayerHidden: {
      zIndex: 0,
    },
    subScreenLayer: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      zIndex: 2,
      backgroundColor: colors.background,
    },
  });
