import React, { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { t } from '../../shared/i18n';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { Text } from '../../shared/ui';
import { containerRoute, type JobContainerItem } from './jobData';

const COLLAPSED_ROWS = 3;

/** Each container of a Job on its own row: code, then the shelf it leaves and the shelf it goes to. */
export function ContainerRoutes({ containers }: { containers: JobContainerItem[] }) {
  const { styles, colors } = useThemedStyles(createStyles);
  const places = usePlaceDirectory();
  const [showAll, setShowAll] = useState(false);
  if (!containers.length) {
    return <Text variant="caption" color={colors.textSecondary}>{t('Unknown Container')}</Text>;
  }
  const rows = showAll ? containers : containers.slice(0, COLLAPSED_ROWS);
  const hidden = containers.length - rows.length;
  return (
    <View style={styles.list}>
      {rows.map(container => {
        const { from, to } = containerRoute(container, places);
        return (
          <View
            key={container.containerId || container.code}
            style={styles.row}
            accessible
            accessibilityLabel={t('Container {code} from {from} to {to}', { code: container.code, from, to })}
          >
            <Text style={styles.code} numberOfLines={1}>{container.code}</Text>
            <Text variant="caption" color={colors.textSecondary} style={styles.route}>
              {from}
              {'  →  '}
              <Text style={styles.to}>{to}</Text>
            </Text>
          </View>
        );
      })}
      {hidden > 0 ? (
        <Pressable onPress={() => setShowAll(true)} accessibilityRole="button" hitSlop={8}>
          <Text variant="caption" color="primaryText">{t('Show {count} more containers', { count: hidden })}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    list: { gap: 6 },
    row: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
    code: { fontFamily: typography.fontMono, fontWeight: '700', fontSize: 13, lineHeight: 18, color: colors.textPrimary, flexShrink: 0 },
    route: { flex: 1, textAlign: 'right', lineHeight: 18 },
    to: { fontWeight: '700', color: colors.textPrimary },
  });
