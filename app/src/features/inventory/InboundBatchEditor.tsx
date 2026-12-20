import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, TextInput, type TextStyle, View } from 'react-native';
import { animateNextLayout } from '../../shared/motion/layoutTransition';
import { Box, Check, Trash2 } from 'lucide-react-native';
import { t } from '../../shared/i18n';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { ThemeColors } from '../../shared/theme/colors';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { radii } from '../../shared/theme/radii';
import { typography } from '../../shared/theme/typography';
import { Button, CurvedChevronRight, SharpMinus, SharpPlus, Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { ReceivingProductPicker } from './ReceivingProductPicker';
import { applyBatchGroupProduct, batchCounts, newBatchGroup, type InboundBatchGroup } from './inboundBatch';

const webNoOutline: TextStyle | undefined =
  Platform.OS === 'web' ? ({ outlineStyle: 'none', outlineWidth: 0 } as unknown as TextStyle) : undefined;

function animateLayout() {
  if (Platform.OS !== 'web') {
    animateNextLayout();
  }
}

interface Props {
  requestedCount: string;
  groups: InboundBatchGroup[];
  editable: boolean;
  onChange: (groups: InboundBatchGroup[]) => void;
}

export function InboundBatchEditor({ requestedCount, groups, editable, onChange }: Props) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [picker, setPicker] = useState<string | null>(null);
  const { total, assigned } = batchCounts(requestedCount, groups);
  const matched = total !== null && total > 0 && assigned === total;
  const edit = (key: string, apply: (group: InboundBatchGroup) => InboundBatchGroup) => {
    if (editable) onChange(groups.map((group) => (group.key === key ? apply(group) : group)));
  };

  return (
    <View style={styles.section}>
      <View style={styles.between}>
        <Text variant="caption" color="textMuted" style={styles.eyebrow}>
          Products
        </Text>
        <View style={[styles.progressPill, matched && styles.progressMatched]}>
          {matched ? <Check size={13} strokeWidth={2.4} color={colors.successText} /> : null}
          <Text variant="caption" color={matched ? 'successText' : 'textSecondary'} style={styles.progressText}>
            {t('{count} containers in total', { count: total ?? 0 })}
          </Text>
        </View>
      </View>

      {groups.map((group, index) => (
        <View key={group.key} style={styles.group}>
          <View style={styles.productRow}>
            <Pressable
              style={({ pressed }) => [styles.productMain, pressed && editable && styles.rowPressed]}
              accessibilityRole="button"
              accessibilityLabel={t('Choose Product For Group {group}', { group: index + 1 })}
              disabled={!editable}
              onPress={() => {
                triggerHaptic('tap');
                setPicker(group.key);
              }}
            >
              <View style={[styles.productIcon, group.product && styles.productIconSelected]}>
                <Box
                  size={18}
                  strokeWidth={1.85}
                  color={group.product ? colors.primaryText : colors.textSecondary}
                />
              </View>
              <View style={styles.flex}>
                <Text
                  variant="bodyMedium"
                  fontWeight={group.product ? '700' : '600'}
                  color="textPrimary"
                  numberOfLines={1}
                >
                  {group.product?.name || t('Select product')}
                </Text>
                <Text variant="caption" color="textSecondary" numberOfLines={1}>
                  {group.product?.sku || t('Product Group {group}', { group: index + 1 })}
                </Text>
              </View>
              <CurvedChevronRight size={15} color={colors.textSecondary} />
            </Pressable>
            {groups.length > 1 ? (
              <Pressable
                style={({ pressed }) => [styles.deleteBtn, pressed && editable && styles.deletePressed]}
                disabled={!editable}
                accessibilityRole="button"
                accessibilityState={{ disabled: !editable }}
                accessibilityLabel={t('Remove Product Group {group}', { group: index + 1 })}
                onPress={() => {
                  triggerHaptic('tap');
                  animateLayout();
                  onChange(groups.filter((item) => item.key !== group.key));
                }}
              >
                <Trash2 size={17} color={colors.textMuted} />
              </Pressable>
            ) : null}
          </View>

          <View style={styles.insetDivider} />

          <View style={styles.inlineRow}>
            <Text variant="bodyMedium" fontWeight="600" style={styles.flex}>
              Containers
            </Text>
            <CompactStepper
              value={group.containerCount}
              editable={editable}
              label={t('Containers In Group {group}', { group: index + 1 })}
              onChange={(containerCount) => edit(group.key, (previous) => ({ ...previous, containerCount }))}
            />
          </View>

          <View style={styles.insetDivider} />

          <View style={styles.inlineRow}>
            <Text variant="bodyMedium" fontWeight="600" style={styles.flex}>
              Units / container
            </Text>
            <TextInput
              style={[
                styles.inlineValueInput,
                styles.tabularNums,
                group.quantity ? styles.inlineValueFilled : styles.inlineValueEmpty,
                webNoOutline,
              ]}
              value={group.quantity}
              onChangeText={(quantity) =>
                edit(group.key, (previous) => ({ ...previous, quantity: quantity.replace(/[^0-9.,]/g, '').slice(0, 16) }))
              }
              placeholder={t('Enter qty')}
              placeholderTextColor={colors.textMuted}
              keyboardType="decimal-pad"
              returnKeyType="done"
              selectTextOnFocus
              editable={editable}
              accessibilityLabel={t('Quantity Per Container In Group {group}', { group: index + 1 })}
            />
          </View>
        </View>
      ))}

      <Button
        title="Add Product"
        icon={SharpPlus}
        variant="secondary"
        disabled={!editable || groups.length >= 20}
        onPress={() => {
          triggerHaptic('tap');
          animateLayout();
          onChange([...groups, newBatchGroup(groups, '1')]);
        }}
      />

      {picker && editable && groups.some((group) => group.key === picker) ? (
        <ReceivingProductPicker
          selectedProduct={groups.find((group) => group.key === picker)?.product || null}
          initialBarcode={null}
          onClose={() => setPicker(null)}
          onSelect={(product) => {
            onChange(applyBatchGroupProduct(groups, picker, product));
            setPicker(null);
          }}
        />
      ) : null}
    </View>
  );
}

/** Compact whole-number stepper (1 to 9,999) aligned with CreateContainerScreen. */
function CompactStepper({
  value,
  onChange,
  editable,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  editable: boolean;
  label: string;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const count = Number.parseInt(value, 10) || 0;
  const set = (next: number) => onChange(String(Math.max(1, Math.min(9999, next))));

  return (
    <View style={styles.compactStepper}>
      <Pressable
        style={({ pressed }) => [styles.stepperBtn, (!editable || count <= 1) && styles.disabled, pressed && styles.pressed]}
        hitSlop={6}
        disabled={!editable || count <= 1}
        accessibilityRole="button"
        accessibilityLabel="Fewer"
        onPress={() => {
          triggerHaptic('tap');
          set(count - 1);
        }}
      >
        <SharpMinus size={15} color={!editable || count <= 1 ? colors.textMuted : colors.textPrimary} />
      </Pressable>
      <TextInput
        style={[styles.stepperValue, styles.tabularNums, webNoOutline]}
        value={value}
        editable={editable}
        keyboardType="number-pad"
        maxLength={4}
        selectTextOnFocus
        onChangeText={(text) => onChange(text.replace(/[^0-9]/g, ''))}
        accessibilityLabel={label}
      />
      <Pressable
        style={({ pressed }) => [styles.stepperBtn, (!editable || count >= 9999) && styles.disabled, pressed && styles.pressed]}
        hitSlop={6}
        disabled={!editable || count >= 9999}
        accessibilityRole="button"
        accessibilityLabel="More"
        onPress={() => {
          triggerHaptic('tap');
          set(count + 1);
        }}
      >
        <SharpPlus size={15} color={!editable || count >= 9999 ? colors.textMuted : colors.textPrimary} />
      </Pressable>
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
  StyleSheet.create({
    section: { gap: 10 },
    eyebrow: {
      paddingLeft: 4,
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    progressPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    progressMatched: { backgroundColor: colors.successBg, borderColor: colors.successBorder },
    progressText: { fontWeight: '600', fontVariant: ['tabular-nums'] },
    group: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    productRow: { flexDirection: 'row', alignItems: 'center' },
    productMain: {
      flex: 1,
      minWidth: 0,
      minHeight: 60,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 11,
    },
    productIcon: {
      width: 36,
      height: 36,
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    productIconSelected: {
      backgroundColor: colors.primaryLight,
      borderColor: colors.primaryBorder,
    },
    deleteBtn: {
      width: 46,
      minHeight: 60,
      alignItems: 'center',
      justifyContent: 'center',
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderLeftColor: colors.rowSeparator,
    },
    deletePressed: { backgroundColor: colors.dangerBg },
    insetDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.rowSeparator, marginLeft: 16 },
    inlineRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      minHeight: 54,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    flex: { flex: 1, minWidth: 0, gap: 2 },
    tabularNums: { fontVariant: ['tabular-nums'] },
    compactStepper: {
      flexDirection: 'row',
      alignItems: 'center',
      height: 40,
      padding: 3,
      borderRadius: radii.control,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
    },
    stepperBtn: {
      width: 32,
      height: 32,
      borderRadius: 7,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surface,
    },
    stepperValue: {
      width: 48,
      height: 30,
      padding: 0,
      textAlign: 'center',
      fontSize: 15,
      ...typography.sansBold,
      color: colors.textPrimary,
    },
    inlineValueInput: {
      minWidth: 104,
      maxWidth: '50%',
      height: 36,
      paddingHorizontal: 0,
      paddingVertical: 0,
      color: colors.textPrimary,
      textAlign: 'right',
    },
    inlineValueEmpty: { fontSize: 15, ...typography.sansRegular },
    inlineValueFilled: { fontSize: 16, ...typography.sansBold },
    rowPressed: { backgroundColor: colors.surfaceSubtle },
    pressed: { opacity: 0.76 },
    disabled: { opacity: 0.45 },
  });
