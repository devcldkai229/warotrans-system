import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityRole,
  Platform,
  Pressable,
  StyleProp,
  StyleSheet,
  View,
  ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { Bell, ScanLine } from 'lucide-react-native';
import {
  EASE_OUT,
  SPRING_POP,
  SPRING_PRESS,
  useReducedMotionPreference,
} from '../../shared/motion';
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

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

function HeaderTrigger({
  onPress,
  accessibilityLabel,
  accessibilityRole = 'button',
  style,
  reducedMotion,
  children,
}: {
  onPress: () => void;
  accessibilityLabel: string;
  accessibilityRole?: AccessibilityRole;
  style: StyleProp<ViewStyle>;
  reducedMotion: boolean;
  children: React.ReactNode;
}) {
  const scale = useSharedValue(1);
  const animatedStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: scale.value }] }),
    Platform.OS === 'web' ? [scale] : undefined,
  );

  return (
    <AnimatedPressable
      onPress={onPress}
      onPressIn={() => {
        if (!reducedMotion) {
          scale.value = withSpring(0.93, SPRING_PRESS);
        }
      }}
      onPressOut={() => {
        if (!reducedMotion) {
          scale.value = withSpring(1, SPRING_PRESS);
        }
      }}
      hitSlop={4}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      style={[style, animatedStyle]}
    >
      {children}
    </AnimatedPressable>
  );
}

interface AppHeaderProps {
  title?: string;
  eyebrow?: string;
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
  eyebrow,
  operatorName = 'Operator',
  operatorRole = 'Staff',
  initials,
  onLogout,
  initialOpen,
}: AppHeaderProps) {
  const topInset = useTopInset();
  const { styles, colors, isDark } = useThemedStyles(createStyles);
  const { unreadCount } = useRealtimeNotifications();
  const { session } = useAuth();
  const { navigate } = useNavigation();
  const reducedMotion = useReducedMotionPreference();
  const [isAccountOpen, setIsAccountOpen] = useState(initialOpen === 'account');
  const [isNotificationOpen, setIsNotificationOpen] = useState(initialOpen === 'notifications');

  const leftOpacity = useSharedValue(1);
  const leftY = useSharedValue(0);
  const titleKey = title ?? '__brand__';
  const prevTitleKeyRef = useRef(titleKey);

  useEffect(() => {
    if (prevTitleKeyRef.current === titleKey) return;
    prevTitleKeyRef.current = titleKey;
    cancelAnimation(leftOpacity);
    cancelAnimation(leftY);
    if (reducedMotion) {
      leftOpacity.value = 0.65;
      leftY.value = 0;
      leftOpacity.value = withTiming(1, { duration: 100, easing: EASE_OUT });
      return;
    }
    leftOpacity.value = 0;
    leftY.value = 4;
    leftOpacity.value = withTiming(1, { duration: 140, easing: EASE_OUT });
    leftY.value = withTiming(0, { duration: 140, easing: EASE_OUT });
  }, [titleKey, reducedMotion, leftOpacity, leftY]);

  const leftAnimatedStyle = useAnimatedStyle(
    () => ({
      opacity: leftOpacity.value,
      transform: [{ translateY: leftY.value }],
    }),
    Platform.OS === 'web' ? [leftOpacity, leftY] : undefined,
  );

  const badgeScale = useSharedValue(1);
  const prevUnreadRef = useRef(unreadCount);
  useEffect(() => {
    const prev = prevUnreadRef.current;
    prevUnreadRef.current = unreadCount;
    if (reducedMotion || unreadCount <= 0) return;
    if (unreadCount > prev) {
      cancelAnimation(badgeScale);
      badgeScale.value = withSequence(
        withTiming(1.25, { duration: 105, easing: EASE_OUT }),
        withSpring(1, SPRING_POP),
      );
    }
  }, [unreadCount, reducedMotion, badgeScale]);

  const badgeAnimatedStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: badgeScale.value }] }),
    Platform.OS === 'web' ? [badgeScale] : undefined,
  );

  const avatarInitials = initials ?? initialsOf(operatorName);

  return (
    <View style={[styles.header, { paddingTop: topInset + 4 }]}>
      <View style={styles.row}>
        {/* Left: Editorial Display Title (on secondary tabs) or Brand Wordmark (on Home) */}
        <Animated.View style={[styles.leftGroup, leftAnimatedStyle]}>
          {title ? (
            <View style={styles.titleBlock}>
              {eyebrow ? (
                <Text
                  mono
                  color={colors.textMuted}
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.2}
                  style={styles.eyebrow}
                >
                  {eyebrow}
                </Text>
              ) : null}
              <Text variant="display" color={colors.textPrimary} numberOfLines={1} style={styles.title}>
                {title}
              </Text>
            </View>
          ) : (
            <View style={styles.brandRow}>
              <BrandMark size={38} />
              <View style={styles.brandTextBlock}>
                <Text
                  display="bold"
                  color={colors.textPrimary}
                  numberOfLines={1}
                  style={styles.brandWordmark}
                >
                  WaroTrans
                </Text>
                <Text
                  mono
                  color={colors.textMuted}
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.2}
                  style={styles.brandTagline}
                >
                  AMR Floor
                </Text>
              </View>
            </View>
          )}
        </Animated.View>

        {/* Right: Scan + Notification Bell + Operator Avatar */}
        <View style={styles.rightGroup}>
          <HeaderTrigger
            onPress={() => {
              triggerHaptic('tap');
              navigate('scanner');
            }}
            accessibilityLabel={t('Scan a code')}
            style={styles.iconBtn}
            reducedMotion={reducedMotion}
          >
            <ScanLine size={21} color={colors.textPrimary} strokeWidth={2} />
          </HeaderTrigger>

          <HeaderTrigger
            onPress={() => {
              triggerHaptic('tap');
              setIsNotificationOpen(true);
            }}
            accessibilityLabel={t('Notifications, {count} unread', { count: unreadCount })}
            style={styles.iconBtn}
            reducedMotion={reducedMotion}
          >
            <Bell size={21} color={colors.textPrimary} strokeWidth={2} />
            {unreadCount > 0 && (
              <Animated.View style={[styles.notifBadge, badgeAnimatedStyle]}>
                <Text style={styles.notifBadgeText} maxFontSizeMultiplier={1.2}>
                  {unreadCount > 99 ? '99+' : unreadCount}
                </Text>
              </Animated.View>
            )}
          </HeaderTrigger>

          <HeaderTrigger
            onPress={() => {
              triggerHaptic('tap');
              setIsAccountOpen(true);
            }}
            accessibilityLabel={t('Account menu for {name}', { name: operatorName })}
            style={styles.avatar}
            reducedMotion={reducedMotion}
          >
            <Text display="bold" color={isDark ? colors.textPrimary : colors.darkActionText} style={styles.avatarText}>
              {avatarInitials}
            </Text>
          </HeaderTrigger>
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
    titleBlock: {
      flex: 1,
      minWidth: 0,
      justifyContent: 'center',
    },
    eyebrow: {
      fontSize: 10,
      lineHeight: 12,
      letterSpacing: 1.15,
      textTransform: 'uppercase',
      marginBottom: 1,
    },
    title: {
      fontSize: 23,
      lineHeight: 27,
      letterSpacing: -0.65,
    },
    brandRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minWidth: 0,
    },
    brandTextBlock: {
      justifyContent: 'center',
      minWidth: 0,
    },
    brandWordmark: {
      fontSize: 18,
      lineHeight: 21,
      letterSpacing: -0.5,
    },
    brandTagline: {
      fontSize: 10,
      lineHeight: 12,
      letterSpacing: 1.05,
      textTransform: 'uppercase',
      marginTop: 1,
    },
    rightGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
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
      top: 1,
      right: -4,
      minWidth: 17,
      height: 17,
      borderRadius: 8.5,
      backgroundColor: colors.danger,
      borderWidth: 1.5,
      borderColor: headerBg,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 4,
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
      marginLeft: 10,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: isDark ? colors.surfaceMuted : colors.darkAction,
      borderWidth: 1,
      borderColor: isDark ? colors.borderStrong : colors.darkActionBorder,
    },
    avatarPressed: {
      opacity: 0.85,
      transform: [{ scale: 0.95 }],
    },
    avatarText: {
      fontSize: 12.5,
      letterSpacing: 0.3,
      color: isDark ? colors.textPrimary : colors.darkActionText,
    },
  });
};