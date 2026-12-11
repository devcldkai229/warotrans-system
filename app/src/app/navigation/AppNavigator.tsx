import React, { useEffect, useState } from 'react';
import { Platform, StyleSheet, View, ViewStyle } from 'react-native';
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
import { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { UserSession } from '../../shared/types/contracts';
import { BottomTabBar } from './BottomTabBar';
import { isMainTabScreen, MainTab, useNavigation } from './NavigationContext';

const WEB_HIDDEN_STYLE: ViewStyle | null =
  Platform.OS === 'web' ? ({ visibility: 'hidden' } as unknown as ViewStyle) : null;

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
  const { currentScreen, params } = useNavigation();
  const styles = useThemedStyles(createStyles);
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
            <View
              key={tab}
              pointerEvents={isVisible ? 'auto' : 'none'}
              accessibilityElementsHidden={!isVisible}
              importantForAccessibility={isVisible ? 'yes' : 'no-hide-descendants'}
              style={[
                styles.tabLayer,
                isVisible ? styles.tabLayerVisible : styles.tabLayerHidden,
                !isVisible && WEB_HIDDEN_STYLE,
              ]}
            >
              {renderMainTab(tab, isVisible)}
            </View>
          );
        })}

        {!isMainTab && (
          <View style={styles.subScreenLayer}>
            {renderSubScreen()}
          </View>
        )}
      </View>

      {!isMainTab && currentScreen !== 'offline_hud' && <RealtimeStatusBanner mode="floating" />}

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
      opacity: 1,
    },
    tabLayerHidden: {
      zIndex: 0,
      opacity: 0,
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
