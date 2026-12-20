import React from 'react';
import { StyleSheet, View } from 'react-native';
import { t } from '../../shared/i18n';
import type { ThemeColors } from '../../shared/theme/colors';
import { useTheme, useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { Button, CurvedArrowRight, StatusPill, Text } from '../../shared/ui';
import { ContainerRoutes } from '../jobs/ContainerRoutes';
import { JOB_STATUS_PRESENTATION, type AppJobItem } from '../jobs/jobData';
import { displayCode } from '../../shared/displayCode';

interface Props {
  /** The robot's current Job; null when it has none. */
  job: AppJobItem | null;
  loading: boolean;
  error: boolean;
  onOpenJob: (jobId: string) => void;
}

/** What the tapped robot is working on, shown inside its details sheet on the map. */
export function RobotJobCard({ job, loading, error, onOpenJob }: Props) {
  const styles = useThemedStyles(createStyles);
  const { colors } = useTheme();
  if (!job) {
    return (
      <View style={styles.card}>
        <Text variant="bodyMedium" color={error ? colors.dangerText : colors.textSecondary} textAlign="center">
          {t(error ? 'Jobs Unavailable' : loading ? 'Loading Jobs…' : 'No current Job')}
        </Text>
      </View>
    );
  }
  const waiting = Boolean(job.hasWaitingHandover);
  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.code} numberOfLines={1}>{displayCode(job.jobNo)}</Text>
        <StatusPill
          status={job.status}
          label={waiting ? 'Awaiting Handover' : JOB_STATUS_PRESENTATION[job.status]?.label || job.status}
          size="sm"
          dot
        />
      </View>
      <ContainerRoutes key={job.id} containers={job.containers} />
      <Button
        title={waiting ? 'Verify Handover' : 'View Job Detail'}
        variant="secondary"
        size="sm"
        icon={CurvedArrowRight}
        iconPosition="right"
        onPress={() => onOpenJob(job.id)}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    card: {
      gap: 9,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 12,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceMuted,
    },
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    code: { flex: 1, fontFamily: typography.fontMono, fontWeight: '700', fontSize: 15, lineHeight: 20, color: colors.textPrimary },
  });
