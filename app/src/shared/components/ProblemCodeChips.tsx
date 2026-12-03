import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Check } from 'lucide-react-native';
import type { ContainerProblem } from '../containerProblems';
import { t } from '../i18n';
import type { ThemeColors } from '../theme/colors';
import { radii } from '../theme/radii';
import { useThemedStyles } from '../theme/ThemeContext';
import { Text } from '../ui';

interface Props {
  problems: ContainerProblem[];
  selected: string[];
  onChange: (codes: string[]) => void;
  /** Several problems at once (a failed inspection); otherwise one. */
  multiple?: boolean;
  tone?: 'primary' | 'danger';
  disabled?: boolean;
}

/** Compact 1-line problem chips. */
export function ProblemCodeChips({
  problems,
  selected,
  onChange,
  multiple = false,
  tone = 'primary',
  disabled = false,
}: Props) {
  const { styles, colors } = useThemedStyles(createStyles);
  const toggle = (code: string) => {
    if (disabled) return;
    if (!multiple) {
      onChange(selected[0] === code ? [] : [code]);
      return;
    }
    onChange(selected.includes(code) ? selected.filter((item) => item !== code) : [...selected, code]);
  };
  return (
    <View style={styles.list} accessibilityRole={multiple ? undefined : 'radiogroup'}>
      {problems.map((problem) => {
        const on = selected.includes(problem.code);
        const onTextColor = tone === 'danger' ? 'dangerText' : 'primaryText';
        const onCheckColor = tone === 'danger' ? colors.dangerText : colors.primaryText;
        return (
          <Pressable
            key={problem.code}
            onPress={() => toggle(problem.code)}
            disabled={disabled}
            style={({ pressed }) => [
              styles.chip,
              on && (tone === 'danger' ? styles.chipDangerOn : styles.chipPrimaryOn),
              pressed && styles.pressed,
            ]}
            accessibilityRole={multiple ? 'checkbox' : 'radio'}
            accessibilityState={{ checked: on, disabled }}
            accessibilityLabel={t(problem.label)}
          >
            {on ? <Check size={14} color={onCheckColor} strokeWidth={2.4} /> : null}
            <Text variant="caption" fontWeight={on ? '700' : '600'} color={on ? onTextColor : 'textPrimary'}>
              {t(problem.label)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    list: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    chip: {
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: radii.pill,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    chipPrimaryOn: {
      borderColor: colors.primaryBorder,
      backgroundColor: colors.primaryLight,
    },
    chipDangerOn: {
      borderColor: colors.dangerBorder,
      backgroundColor: colors.dangerBg,
    },
    pressed: {
      opacity: 0.8,
    },
  });
