import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { getCurrentAccount } from '../../shared/api/identityApi';
import { realtimeClient, useRealtimeEvents } from '../../shared/realtime';
import {
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  RefreshCw,
  WifiOff,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { t } from '../../shared/i18n';
import { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, Card, Text } from '../../shared/ui';

export function OfflineBannerHUD() {
  const { styles, colors } = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const { goBack } = useNavigation();
  const { isConnected } = useRealtimeEvents();
  const connection = useQuery({ queryKey: ['connection-check'], queryFn: getCurrentAccount, retry: false });

  return (
    <View style={styles.container}>
      <SubScreenHeader label="Network Resiliency" title="Connection Status" onBack={goBack} />
      <View style={styles.banner}>
        <View style={styles.bannerLeft}>
          <WifiOff size={18} color={colors.warningText} />
          <View style={styles.bannerTextCol}>
            <Text variant="bodyMedium" fontWeight="700" color="warningText">
              Offline Actions Unavailable
            </Text>
            <Text variant="caption" color="warningText">
              Unsent actions are not saved on this device or replayed automatically.
            </Text>
          </View>
        </View>
      </View>
      <ScrollView contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(insets.bottom, 20) + 28 }]}>
        <Card padding="md" gap={8}>
          <Text variant="headline">Server Connection</Text>
          <Text variant="body" color="textSecondary">
            {connection.isFetching
              ? 'Checking server…'
              : connection.error
                ? 'Server check failed. Reconnect and retry.'
                : connection.data
                  ? 'Server responded to the last check.'
                  : 'Server has not been checked.'}
          </Text>
          <Text variant="body" color="textSecondary">
            {t('Live updates: {status}. This is separate from the server check.', {
              status: t(isConnected ? 'Connected' : 'Disconnected'),
            })}
          </Text>
        </Card>
        <Card padding="md" gap={8}>
          <Text variant="headline">If An Action Fails</Text>
          <Text variant="body" color="textSecondary">
            Reconnect, reopen the Job or request, and check its current status before trying again. The server may have received an action even if its response was lost.
          </Text>
        </Card>
        <Button
          title="Check Connection"
          icon={RefreshCw}
          onPress={() => {
            void connection.refetch();
            if (!realtimeClient.isConnected) {
              void realtimeClient.start().catch(() => {});
            }
          }}
          loading={connection.isFetching}
          disabled={connection.isFetching}
          size="lg"
          fullWidth
        />
      </ScrollView>
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.warningBg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.warningBorder,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  bannerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  bannerTextCol: {
    flex: 1,
    gap: 2,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 48,
    gap: 14,
  },
});
