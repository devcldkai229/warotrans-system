import React, { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Bell, ScanLine } from 'lucide-react-native';
import { ThemeColors } from '../../shared/theme/colors';
import { useTopInset } from '../../shared/theme/layout';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Text } from '../../shared/ui';
import { BrandMark } from '../../shared/components/BrandMark';
import { triggerHaptic } from '../../shared/utils/haptics';
import { t } from '../../shared/i18n';
import { AccountSheet } from './AccountSheet';
import { NotificationSheet } from './NotificationSheet';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { useRealtimeNotifications } from '../../shared/realtime';
import { useAuth } from '../../features/auth/authContext';
import { useNavigation } from '../navigation/NavigationContext';

interface AppHeaderProps {
  title?: string;
  operatorName?: string;
  operatorRole?: string;
  initials?: string;
  onLogout?: () => void;
  initialOpen?: 'account' | 'notifications';
}

function initialsOf(name: string): string {
  return (
    name
      .split(' ')
      .filter(Boolean)
      .map((part) => part[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'OP'
  );
}

/**
 * Enterprise Calm Operations Home Header.
 *
 * Structure:
 *   - Left: BrandMark (40px).
 *   - Right: Quick Search (40px) + Notification Bell with Badge (40px) + Operator Avatar (40px).
 */
export function AppHeader({
  title,
  operatorName = 'Alex Tran',
  operatorRole = 'Staff',
  initials,
  onLogout,
  initialOpen,
}: AppHeaderProps) {
  const topInset = useTopInset();
  const { styles, colors } = useThemedStyles(createStyles);
  const { unreadCount } = useRealtimeNotifications();
  const { session } = useAuth();
  const { navigate } = useNavigation();
  const [isAccountOpen, setIsAccountOpen] = useState(initialOpen === 'account');
  const [isNotificationOpen, setIsNotificationOpen] = useState(initialOpen === 'notifications');

  const avatarInitials = initials ?? initialsOf(operatorName);

  return (
    <View style={[styles.header, { paddingTop: topInset + 4 }]}>
      <View style={styles.row}>
        {/* Left: Screen Title (on secondary tabs) or Brand Mark (on Home) */}
        <View style={styles.leftGroup}>
          {title ? (
            <Text variant="display" color={colors.textPrimary} numberOfLines={1} style={styles.title}>
              {title}
            </Text>
          ) : (
            <BrandMark size={40} />
          )}
        </View>

        {/* Right: Notification Bell + Operator Avatar */}
        <View style={styles.rightGroup}>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              navigate('scanner');
            }}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('Scan a code')}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.iconBtnPressed]}
          >
            <ScanLine size={21} color={colors.textPrimary} strokeWidth={2} />
          </Pressable>

          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              setIsNotificationOpen(true);
            }}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('Notifications, {count} unread', { count: unreadCount })}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.iconBtnPressed]}
          >
            <Bell size={21} color={colors.textPrimary} strokeWidth={2} />
            {unreadCount > 0 && (
              <View style={styles.notifBadge}>
                <Text style={styles.notifBadgeText} maxFontSizeMultiplier={1.2}>
                  {unreadCount > 99 ? '99+' : unreadCount}
                </Text>
              </View>
            )}
          </Pressable>

          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              setIsAccountOpen(true);
            }}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('Account menu for {name}', { name: operatorName })}
            style={({ pressed }) => [styles.avatar, pressed && styles.avatarPressed]}
          >
            <Text variant="label" color={colors.textPrimary} style={styles.avatarText}>
              {avatarInitials}
            </Text>
          </Pressable>
        </View>
      </View>

      <AccountSheet
        visible={isAccountOpen}
        operatorName={operatorName}
        operatorUsername={session?.username}
        operatorRole={operatorRole}
        initials={avatarInitials}
        onClose={() => setIsAccountOpen(false)}
        onLogout={onLogout}
        onReportHazard={sessionIs(session, ROLES.everyone) ? () => navigate('block_path') : undefined}
        onChangePassword={() => navigate('change_password')}
        onOpenManualDrive={
          sessionIs(session, ROLES.adminOrTechnician)
            ? () => navigate('manual_drive')
            : undefined
        }
      />

      <NotificationSheet
        visible={isNotificationOpen}
        onClose={() => setIsNotificationOpen(false)}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) => {
  const headerBg = isDark ? colors.background : colors.surface;
  return StyleSheet.create({
    header: {
      backgroundColor: headerBg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
      paddingHorizontal: 16,
      paddingBottom: 10,
      zIndex: 999,
      ...(isDark ? null : shadows.sm),
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 56,
    },
    leftGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      flex: 1,
      minWidth: 0,
    },
    title: {
      fontSize: 22,
      lineHeight: 28,
      fontWeight: '700',
      letterSpacing: -0.4,
    },
    rightGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      marginLeft: 8,
    },
    iconBtn: {
      width: 40,
      height: 40,
      borderRadius: radii.full,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
    },
    iconBtnPressed: {
      opacity: 0.55,
      transform: [{ scale: 0.94 }],
    },
    notifBadge: {
      position: 'absolute',
      top: 2,
      left: 21,
      minWidth: 16,
      height: 16,
      borderRadius: 8,
      backgroundColor: colors.danger,
      borderWidth: 1.5,
      borderColor: headerBg,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 3.5,
    },
    notifBadgeText: {
      color: '#ffffff',
      fontSize: 9.5,
      fontWeight: '800',
      lineHeight: 11,
    },
    avatar: {
      width: 36,
      height: 36,
      borderRadius: 18,
      marginLeft: 8,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceMuted,
      borderWidth: 1,
      borderColor: isDark ? colors.borderStrong : colors.border,
    },
    avatarPressed: {
      opacity: 0.85,
      transform: [{ scale: 0.95 }],
    },
    avatarText: {
      fontWeight: '700',
      fontSize: 13,
      color: colors.textPrimary,
    },
  });
};