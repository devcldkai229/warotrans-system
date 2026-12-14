import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AlertCircle, Check, Eye, EyeOff, Globe, ShieldCheck } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { ApiError } from '../../shared/api/client';
import { BrandMark } from '../../shared/components/BrandMark';
import { SubScreenHeader } from '../../shared/components/SubScreenHeader';
import { toast } from '../../shared/context/ToastContext';
import { translateText } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import { ThemeColors } from '../../shared/theme/colors';
import { useTopInset } from '../../shared/theme/layout';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { Button, Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useAuth } from './authContext';
import { MIN_PASSWORD_LENGTH, passwordProblem } from './passwordPolicy';

export interface ChangePasswordScreenProps {
  /** True when the backend requires replacing a temporary password before opening the app. */
  forced?: boolean;
}

function describeError(error: unknown, forced: boolean): string {
  if (error instanceof ApiError) {
    if (error.code === 'current_password_incorrect') {
      return forced ? 'The temporary password is incorrect.' : 'The current password is incorrect.';
    }
    if (error.code === 'password_contains_username') {
      return 'The password must not contain your username.';
    }
    return error.message;
  }
  return 'The password could not be changed. Check the connection and try again.';
}

interface PasswordFieldRowProps {
  label: string;
  placeholder: string;
  value: string;
  onChangeText: (value: string) => void;
  shown: boolean;
  onToggleShown: () => void;
  autoComplete: 'current-password' | 'new-password';
  textContentType: 'password' | 'newPassword';
  returnKeyType: 'next' | 'done';
  onSubmitEditing?: () => void;
  blurOnSubmit?: boolean;
  inputRef?: React.RefObject<React.ComponentRef<typeof TextInput> | null>;
  editable: boolean;
  isFirst?: boolean;
  isLast?: boolean;
}

function PasswordFieldRow({
  label,
  placeholder,
  value,
  onChangeText,
  shown,
  onToggleShown,
  autoComplete,
  textContentType,
  returnKeyType,
  onSubmitEditing,
  blurOnSubmit,
  inputRef,
  editable,
  isFirst,
  isLast,
}: PasswordFieldRowProps) {
  const [focused, setFocused] = useState(false);
  const { styles, colors } = useThemedStyles(createStyles);
  const { t } = useLanguage();

  return (
    <View
      style={[
        styles.fieldRow,
        isFirst && styles.fieldRowFirst,
        isLast && styles.fieldRowLast,
        focused && styles.fieldRowFocused,
      ]}
    >
      <Text variant="caption" color={focused ? 'primaryText' : 'textSecondary'} style={styles.fieldRowLabel}>
        {label}
      </Text>
      <View style={styles.inputLine}>
        <TextInput
          ref={inputRef}
          value={value}
          onChangeText={onChangeText}
          placeholder={t(placeholder)}
          placeholderTextColor={colors.textMuted}
          secureTextEntry={!shown}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete={autoComplete}
          textContentType={textContentType}
          returnKeyType={returnKeyType}
          blurOnSubmit={blurOnSubmit}
          onSubmitEditing={onSubmitEditing}
          editable={editable}
          accessibilityLabel={t(label)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={styles.textInput}
        />
        <Pressable
          onPress={() => {
            triggerHaptic('tap');
            onToggleShown();
          }}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={t(shown ? 'Hide password' : 'Show password')}
          accessibilityState={{ selected: shown }}
          style={({ pressed }) => [styles.eyeBtn, pressed && styles.eyeBtnPressed]}
        >
          {shown ? (
            <EyeOff size={17} color={colors.textSecondary} strokeWidth={1.9} />
          ) : (
            <Eye size={17} color={colors.textMuted} strokeWidth={1.9} />
          )}
        </Pressable>
      </View>
    </View>
  );
}

/**
 * IDN-01: shown instead of every other screen while the account holds a temporary password
 * (new account or Admin reset), and also reachable voluntarily from the Account menu at any time.
 * Changing the password revokes every other active session for the account.
 */
export function ChangePasswordScreen({ forced }: ChangePasswordScreenProps = {}) {
  const { session, changePassword, logout } = useAuth();
  const { goBack } = useNavigation();
  const { language, toggleLanguage, t } = useLanguage();
  const topInset = useTopInset();
  const insets = useSafeAreaInsets();
  const { styles, colors } = useThemedStyles(createStyles);

  const isForced = forced ?? Boolean(session?.mustChangePassword);
  const nextInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const confirmInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const mountedRef = useRef(true);

  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNext, setShowNext] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android' || isForced || !busy) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [isForced, busy]);

  const clearError = () => {
    if (error) setError(null);
  };

  const rules = useMemo(() => {
    const username = session?.username ?? '';
    const hasLength = next.length >= MIN_PASSWORD_LENGTH;
    const hasLetterAndDigit = /[A-Za-z]/.test(next) && /\d/.test(next);
    const noUsername =
      next.length > 0 &&
      (username.length < 3 || !next.toLowerCase().includes(username.toLowerCase()));
    const matches = next.length > 0 && confirm.length > 0 && next === confirm;
    return [
      { key: 'len', label: t('{min}+ characters', { min: MIN_PASSWORD_LENGTH }), met: hasLength },
      { key: 'mix', label: t('Letter & number'), met: hasLetterAndDigit },
      { key: 'user', label: t('No username'), met: noUsername },
      { key: 'match', label: t('Passwords match'), met: matches },
    ];
  }, [next, confirm, session?.username, t]);

  const submit = async () => {
    if (busy || !session) return;
    if (!current) {
      setError(isForced ? 'Enter your temporary password.' : 'Enter your current password.');
      return;
    }
    const problem = passwordProblem(next, confirm, session.username);
    if (problem) {
      setError(problem);
      return;
    }
    if (next === current) {
      setError('The new password must differ from the current one.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      if (!mountedRef.current) return;
      triggerHaptic('success');
      if (!isForced) {
        toast.success(t('Password updated. Other devices were signed out.'));
        goBack();
      } else {
        toast.success(t('Password updated.'));
      }
    } catch (caught) {
      if (!mountedRef.current) return;
      triggerHaptic('error');
      setError(describeError(caught, isForced));
      setBusy(false);
    }
  };

  const roleLabel =
    session?.role === 'ADMIN' ? 'Admin' : session?.role === 'TECHNICIAN' ? 'Technician' : 'Staff';

  const passwordForm = (
    <View style={styles.formStack}>
      {/* Group 1: Verify Current / Temporary Password */}
      <View style={styles.section}>
        <Text variant="caption" color="textMuted" style={styles.sectionCaption}>
          {isForced ? 'Temporary Credentials' : 'Verify Identity'}
        </Text>
        <View style={styles.groupCard}>
          <PasswordFieldRow
            label={isForced ? 'Temporary Password' : 'Current Password'}
            placeholder={isForced ? 'Enter temporary password' : 'Enter current password'}
            value={current}
            onChangeText={(value) => {
              setCurrent(value);
              clearError();
            }}
            shown={showCurrent}
            onToggleShown={() => setShowCurrent((v) => !v)}
            autoComplete="current-password"
            textContentType="password"
            returnKeyType="next"
            blurOnSubmit={false}
            onSubmitEditing={() => nextInputRef.current?.focus()}
            editable={!busy}
            isFirst
            isLast
          />
        </View>
      </View>

      {/* Group 2: New Password + Confirmation */}
      <View style={styles.section}>
        <Text variant="caption" color="textMuted" style={styles.sectionCaption}>
          New Credentials
        </Text>
        <View style={styles.groupCard}>
          <PasswordFieldRow
            inputRef={nextInputRef}
            label="New Password"
            placeholder="Choose a new password"
            value={next}
            onChangeText={(value) => {
              setNext(value);
              clearError();
            }}
            shown={showNext}
            onToggleShown={() => setShowNext((v) => !v)}
            autoComplete="new-password"
            textContentType="newPassword"
            returnKeyType="next"
            blurOnSubmit={false}
            onSubmitEditing={() => confirmInputRef.current?.focus()}
            editable={!busy}
            isFirst
          />
          <View style={styles.groupDivider} />
          <PasswordFieldRow
            inputRef={confirmInputRef}
            label="Repeat New Password"
            placeholder="Re-enter new password"
            value={confirm}
            onChangeText={(value) => {
              setConfirm(value);
              clearError();
            }}
            shown={showConfirm}
            onToggleShown={() => setShowConfirm((v) => !v)}
            autoComplete="new-password"
            textContentType="newPassword"
            returnKeyType="done"
            onSubmitEditing={submit}
            editable={!busy}
            isLast
          />
        </View>

        {/* Live Password Policy Indicators */}
        <View style={styles.ruleGrid} accessibilityRole="summary">
          {rules.map((rule) => (
            <View key={rule.key} style={styles.ruleItem}>
              <View style={[styles.ruleDot, rule.met && styles.ruleDotMet]}>
                {rule.met ? <Check size={9} color="#ffffff" strokeWidth={3} /> : null}
              </View>
              <Text
                variant="caption"
                color={rule.met ? 'successText' : 'textMuted'}
                style={[styles.ruleLabel, rule.met && styles.ruleLabelMet]}
              >
                {rule.label}
              </Text>
            </View>
          ))}
        </View>
      </View>

      {error ? (
        <View style={styles.errorBanner} accessibilityRole="alert">
          <AlertCircle size={16} color={colors.dangerText} style={styles.errorIcon} />
          <Text variant="caption" color="dangerText" style={styles.errorText}>
            {translateText(error)}
          </Text>
        </View>
      ) : null}

      <View style={styles.ctaGroup}>
        <Button
          title={busy ? 'Saving…' : 'Save Password'}
          variant="primary"
          size="lg"
          fullWidth
          loading={busy}
          disabled={busy}
          onPress={submit}
        />

        {isForced ? (
          <Button
            title="Sign Out"
            variant="ghost"
            size="md"
            fullWidth
            disabled={busy}
            onPress={logout}
          />
        ) : (
          <View style={styles.footnoteRow}>
            <ShieldCheck size={14} color={colors.textMuted} strokeWidth={1.9} />
            <Text variant="caption" color="textMuted" style={styles.footnoteText}>
              Other devices signed in to this account will be signed out.
            </Text>
          </View>
        )}
      </View>
    </View>
  );

  if (!isForced) {
    return (
      <View style={styles.screen}>
        <SubScreenHeader
          title="Change Password"
          onBack={() => {
            if (busy) return;
            goBack();
          }}
        />
        <KeyboardAvoidingView
          style={styles.scroll}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[
            styles.voluntaryContent,
            { paddingBottom: Math.max(insets.bottom, 20) + 16 },
          ]}
          keyboardShouldPersistTaps="handled"
        >
          {session ? (
            <View style={styles.accountStrip}>
              <View style={styles.avatar}>
                <Text variant="caption" color="#ffffff" style={styles.avatarText}>
                  {session.avatarInitials}
                </Text>
              </View>
              <View style={styles.accountMeta}>
                <Text variant="bodyMedium" fontWeight="600" numberOfLines={1}>
                  {session.fullName}
                </Text>
                <Text variant="caption" color="textMuted" numberOfLines={1}>
                  {`@${session.username} · ${t(roleLabel)}`}
                </Text>
              </View>
            </View>
          ) : null}

          {passwordForm}
        </ScrollView>
        </KeyboardAvoidingView>
      </View>
    );
  }

  const langLabel = language === 'vi' ? 'Tiếng Việt' : 'English';

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[
        styles.forcedContent,
        { paddingTop: topInset + 16, paddingBottom: Math.max(insets.bottom, 20) + 16 },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.topBar}>
        <Pressable
          onPress={() => {
            triggerHaptic('tap');
            toggleLanguage();
          }}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={t('Language: {lang}. Tap to switch language.', { lang: langLabel })}
          style={({ pressed }) => [styles.langPill, pressed && styles.langPillPressed]}
        >
          <Globe size={13} color={colors.primaryText} strokeWidth={2.2} />
          <Text variant="caption" color="textSecondary" style={styles.langLabel}>
            {language === 'vi' ? 'VI · Tiếng Việt' : 'EN · English'}
          </Text>
        </Pressable>
      </View>
      <View style={styles.forcedHeader}>
        <BrandMark />
        <Text variant="display" style={styles.forcedTitle}>
          Choose your own password
        </Text>
        <Text variant="body" color="textSecondary">
          You signed in with a temporary password. Replace it before you start work.
        </Text>
      </View>
      {passwordForm}
    </ScrollView>
    </KeyboardAvoidingView>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
    },
    scroll: {
      flex: 1,
    },
    voluntaryContent: {
      flexGrow: 1,
      paddingHorizontal: 16,
      paddingTop: 18,
      paddingBottom: 36,
      gap: 20,
      maxWidth: 480,
      width: '100%',
      alignSelf: 'center',
    },
    accountStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      ...shadows.sm,
    },
    avatar: {
      width: 38,
      height: 38,
      borderRadius: 19,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: isDark ? '#3a3a3c' : '#1c1c1e',
      borderWidth: isDark ? 1 : 0,
      borderColor: 'rgba(255, 255, 255, 0.16)',
    },
    avatarText: {
      fontSize: 13,
      fontWeight: '700',
      color: '#ffffff',
    },
    accountMeta: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    formStack: {
      gap: 20,
    },
    section: {
      gap: 8,
    },
    sectionCaption: {
      paddingHorizontal: 4,
      fontSize: 12,
      fontWeight: '600',
      letterSpacing: 0.15,
    },
    groupCard: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    groupDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 14,
    },
    fieldRow: {
      paddingLeft: 14,
      paddingRight: 8,
      paddingTop: 10,
      paddingBottom: 8,
      backgroundColor: colors.surface,
    },
    fieldRowFirst: {
      borderTopLeftRadius: radii.lg,
      borderTopRightRadius: radii.lg,
    },
    fieldRowLast: {
      borderBottomLeftRadius: radii.lg,
      borderBottomRightRadius: radii.lg,
    },
    fieldRowFocused: {
      backgroundColor: isDark ? 'rgba(59, 130, 246, 0.06)' : 'rgba(37, 99, 235, 0.03)',
    },
    fieldRowLabel: {
      fontSize: 12,
      fontWeight: '600',
      marginBottom: 2,
    },
    inputLine: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 36,
    },
    textInput: {
      flex: 1,
      minWidth: 0,
      paddingVertical: 6,
      paddingRight: 6,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: '500',
      fontFamily: typography.fontSans,
      color: colors.textPrimary,
    },
    eyeBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
    },
    eyeBtnPressed: {
      opacity: 0.6,
      backgroundColor: colors.surfaceMuted,
    },
    ruleGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      paddingHorizontal: 4,
      paddingTop: 4,
    },
    ruleItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      width: '47%',
    },
    ruleDot: {
      width: 15,
      height: 15,
      borderRadius: 7.5,
      borderWidth: 1.5,
      borderColor: colors.borderStrong,
      alignItems: 'center',
      justifyContent: 'center',
    },
    ruleDotMet: {
      borderColor: colors.success,
      backgroundColor: colors.success,
    },
    ruleLabel: {
      flex: 1,
      minWidth: 0,
      fontSize: 12,
      lineHeight: 16,
      fontWeight: '500',
    },
    ruleLabelMet: {
      fontWeight: '600',
    },
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: radii.md,
      backgroundColor: colors.dangerBg,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
    },
    errorIcon: {
      marginTop: 1,
      flexShrink: 0,
    },
    errorText: {
      flex: 1,
      fontWeight: '500',
    },
    ctaGroup: {
      gap: 12,
      paddingTop: 2,
    },
    footnoteRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: 28,
    },
    footnoteText: {
      fontSize: 12,
      lineHeight: 16,
      textAlign: 'center',
      flexShrink: 1,
    },
    forcedContent: {
      flexGrow: 1,
      paddingHorizontal: 20,
      paddingBottom: 32,
      gap: 20,
      maxWidth: 480,
      width: '100%',
      alignSelf: 'center',
    },
    topBar: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
    },
    langPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 32,
      paddingHorizontal: 10,
      borderRadius: radii.full,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    langPillPressed: {
      opacity: 0.7,
    },
    langLabel: {
      fontWeight: '600',
    },
    forcedHeader: {
      gap: 8,
    },
    forcedTitle: {
      marginTop: 6,
    },
  });
