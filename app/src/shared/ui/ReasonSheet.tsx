import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { X } from 'lucide-react-native';
import { getUserErrorMessage } from '../api/client';
import { t } from '../i18n';
import { radii } from '../theme/radii';
import { triggerHaptic } from '../utils/haptics';
import { BottomSheet } from './BottomSheet';
import { Button } from './Button';
import { Text } from './Text';
import { TextField } from './TextField';
import { useThemedStyles } from '../theme/ThemeContext';
import type { ThemeColors } from '../theme/colors';

interface ReasonSheetProps {
  title: string;
  message?: string;
  confirmTitle: string;
  /** A reason the server requires (reject, takeover); otherwise it may be left empty. */
  required?: boolean;
  danger?: boolean;
  quickReasons?: ReadonlyArray<string>;
  onSubmit: (reason: string) => Promise<void>;
  onClose: () => void;
}

/** Asks for a reason before an action that needs one; the server error stays visible inside the sheet. */
export function ReasonSheet({
  title,
  message,
  confirmTitle,
  required = false,
  danger = false,
  quickReasons,
  onSubmit,
  onClose,
}: ReasonSheetProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null);
  const [customMode, setCustomMode] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const hasQuickReasons = Boolean(quickReasons?.length);
  const showTextField = !hasQuickReasons || customMode;
  const effectiveReason = customMode ? reason.trim() : (selectedPreset ?? reason.trim());

  const submit = async () => {
    if (busy || (required && !effectiveReason)) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(effectiveReason);
    } catch (failure) {
      setError(getUserErrorMessage(failure, 'The action failed. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet onClose={onClose} dismissible={!busy} accessibilityLabel={title} autoHeight>
      <View style={styles.sheetWrap}>
        <View style={styles.headerRow}>
          <Text variant="title" numberOfLines={1} style={styles.headerTitle}>
            {title}
          </Text>
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              onClose();
            }}
            disabled={busy}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="Close"
            style={({ pressed }) => [styles.closeBtn, pressed && styles.closeBtnPressed, busy && styles.disabled]}
          >
            <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
          </Pressable>
        </View>

        <View style={styles.headerDivider} />

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.body}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {message ? (
            <Text variant="caption" color={colors.textSecondary}>
              {message}
            </Text>
          ) : null}

          {quickReasons?.length ? (
            <View style={styles.chipsRow}>
              {quickReasons.map((item) => {
                const label = t(item);
                const selected = selectedPreset === item;
                return (
                  <Pressable
                    key={item}
                    disabled={busy}
                    onPress={() => {
                      triggerHaptic('tap');
                      setCustomMode(false);
                      setSelectedPreset(selected ? null : item);
                      if (error) setError(null);
                    }}
                    style={({ pressed }) => [
                      styles.chip,
                      selected && styles.chipSelected,
                      pressed && styles.pressed,
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                  >
                    <Text
                      variant="caption"
                      fontWeight={selected ? '600' : '500'}
                      color={selected ? colors.darkActionText : colors.textPrimary}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
              <Pressable
                disabled={busy}
                onPress={() => {
                  triggerHaptic('tap');
                  setSelectedPreset(null);
                  setCustomMode(true);
                  if (error) setError(null);
                }}
                style={({ pressed }) => [
                  styles.chip,
                  customMode && styles.chipSelected,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="radio"
                accessibilityState={{ selected: customMode }}
              >
                <Text
                  variant="caption"
                  fontWeight={customMode ? '600' : '500'}
                  color={customMode ? colors.darkActionText : colors.textPrimary}
                >
                  {t('Other')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {showTextField ? (
            <TextField
              label={required ? 'Reason' : 'Reason (Optional)'}
              value={reason}
              onChangeText={(next) => {
                setSelectedPreset(null);
                setReason(next);
                if (error) setError(null);
              }}
              placeholder="Enter a short reason…"
              multiline
              maxLength={500}
              editable={!busy}
            />
          ) : null}

          {error ? <Text variant="body" color={colors.dangerText}>{error}</Text> : null}
        </ScrollView>

        <View style={styles.stickyFooter}>
          <Button
            title={confirmTitle}
            variant={danger ? 'danger' : 'primary'}
            size="lg"
            onPress={submit}
            loading={busy}
            disabled={required && !effectiveReason}
            fullWidth
          />
        </View>
      </View>
    </BottomSheet>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    sheetWrap: {
      flexShrink: 1,
    },
    headerRow: {
      paddingHorizontal: 20,
      paddingTop: 2,
      paddingBottom: 12,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    headerTitle: {
      flex: 1,
    },
    headerDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
    },
    closeBtn: {
      width: 32,
      height: 32,
      borderRadius: radii.full,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceMuted,
    },
    closeBtnPressed: {
      opacity: 0.72,
      transform: [{ scale: 0.94 }],
    },
    scroll: {
      flexGrow: 0,
      flexShrink: 1,
    },
    body: {
      paddingHorizontal: 20,
      paddingTop: 14,
      paddingBottom: 14,
      gap: 14,
    },
    stickyFooter: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 4,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: colors.surface,
    },
    chipsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    chip: {
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 9,
      borderRadius: radii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      justifyContent: 'center',
    },
    chipSelected: {
      borderColor: colors.darkAction,
      backgroundColor: colors.darkAction,
    },
    pressed: {
      opacity: 0.76,
    },
    disabled: {
      opacity: 0.45,
    },
  });
