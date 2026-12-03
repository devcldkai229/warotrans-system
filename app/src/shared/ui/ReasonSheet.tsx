import React, { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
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
  const insets = useSafeAreaInsets();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy || (required && !reason.trim())) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(reason.trim());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The action failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet onClose={busy ? () => {} : onClose} accessibilityLabel={title} autoHeight>
      <View style={[styles.body, { paddingBottom: Math.max(insets.bottom, 20) }]}>
        <View style={styles.headerRow}>
          <Text variant="headline" style={{ flex: 1 }}>
            {title}
          </Text>
          <Pressable
            onPress={onClose}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel="Close"
            style={({ pressed }) => [styles.closeBtn, pressed && { opacity: 0.7 }]}
          >
            <X size={18} color={colors.foregroundStrong} />
          </Pressable>
        </View>

        {message ? (
          <Text variant="caption" color={colors.textSecondary}>
            {message}
          </Text>
        ) : null}

        {quickReasons?.length ? (
          <View style={styles.chipsRow}>
            {quickReasons.map((item) => {
              const label = t(item);
              const selected = reason.trim() === label;
              return (
                <Pressable
                  key={item}
                  disabled={busy}
                  onPress={() => {
                    triggerHaptic('tap');
                    setReason(label);
                    if (error) setError(null);
                  }}
                  style={({ pressed }) => [
                    styles.chip,
                    selected && styles.chipSelected,
                    pressed && { opacity: 0.78 },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                >
                  <Text
                    variant="caption"
                    fontWeight={selected ? '700' : '600'}
                    color={selected ? 'primaryText' : 'textPrimary'}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <TextField
          label={required ? 'Reason' : 'Reason (Optional)'}
          value={reason}
          onChangeText={(next) => {
            setReason(next);
            if (error) setError(null);
          }}
          placeholder="Enter a short reason…"
          multiline
          maxLength={500}
          editable={!busy}
        />

        {error ? <Text variant="body" color={colors.dangerText}>{error}</Text> : null}

        <Button
          title={confirmTitle}
          variant={danger ? 'danger' : 'primary'}
          size="lg"
          onPress={submit}
          loading={busy}
          disabled={required && !reason.trim()}
          fullWidth
        />
      </View>
    </BottomSheet>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    body: {
      paddingHorizontal: 20,
      paddingTop: 12,
      gap: 12,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    closeBtn: {
      width: 44,
      height: 44,
      borderRadius: radii.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceSubtle,
    },
    chipsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    chip: {
      minHeight: 40,
      paddingHorizontal: 13,
      paddingVertical: 8,
      borderRadius: radii.pill,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      justifyContent: 'center',
    },
    chipSelected: {
      borderColor: colors.primaryBorder,
      backgroundColor: colors.primaryLight,
    },
  });
