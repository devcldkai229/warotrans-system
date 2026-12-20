import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { ClipboardCheck } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { getUserErrorMessage, listInspectionCases, type InspectionCase } from '../../shared/api';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { t } from '../../shared/i18n';
import { SkeletonCardList } from '../../shared/motion';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { CurvedChevronRight, EmptyState, ScreenHeader, SegmentedControl, StatusPill, Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useAuth } from '../auth/authContext';
import { transportDate } from '../transport/transportRequestData';
import { CASE_STATUS, placeName, problemLabel } from './inspectionData';
import { displayCode } from '../../shared/displayCode';

/** Packages that failed the quality inspection and stay there until somebody deals with them. */
export function InspectionCasesScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { goBack, navigate } = useNavigation();
  const { session } = useAuth();
  const insets = useSafeAreaInsets();
  const places = usePlaceDirectory();
  const allowed = sessionIs(session, ROLES.adminOrStaff);
  const [scope, setScope] = useState<'OPEN' | 'ALL'>('OPEN');
  const cases = useQuery({
    queryKey: ['inspection-cases', session?.id, scope],
    queryFn: ({ signal }) => listInspectionCases({ status: scope }, signal),
    enabled: allowed,
    refetchInterval: 15_000,
  });

  const renderItem = ({ item }: { item: InspectionCase }) => {
    const status = CASE_STATUS[item.status];
    return (
      <Pressable
        onPress={() => {
          triggerHaptic('tap');
          navigate('inspection_case', { caseId: item.id });
        }}
        accessibilityRole="button"
        style={({ pressed }) => [styles.card, pressed && styles.pressed]}
      >
        <View style={styles.body}>
          <Text variant="bodyMedium" display="bold" numberOfLines={1}>{displayCode(item.barcode)}</Text>
          <Text variant="caption" color="dangerText" numberOfLines={2}>{item.defects.map(problemLabel).join(', ')}</Text>
          <Text variant="caption" color="textSecondary" numberOfLines={1}>
            {`${placeName(places, item.endpointCode)} · ${transportDate(item.failedAt)}`}
          </Text>
          <View style={styles.pill}>
            <StatusPill status={item.status} label={t(status.label)} tone={status.tone} size="sm" />
          </View>
        </View>
        <CurvedChevronRight size={16} color={colors.textMuted} />
      </Pressable>
    );
  };

  return (
    <View style={styles.screen}>
      <ScreenHeader title="Held at the inspection" canGoBack onBack={goBack} />
      {!allowed ? (
        <EmptyState title="Access Unavailable" message="Sign in with a Staff or Admin account." />
      ) : (
        <>
          <View style={styles.controls}>
            <SegmentedControl
              value={scope}
              onChange={value => { triggerHaptic('tap'); setScope(value); }}
              accessibilityLabel="Which packages"
              options={[{ label: 'Waiting now', value: 'OPEN' }, { label: 'All', value: 'ALL' }]}
            />
          </View>
          <FlatList
            data={cases.data?.items ?? []}
            keyExtractor={item => item.id}
            renderItem={renderItem}
            contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 16) + 20 }]}
            refreshControl={
              <RefreshControl
                refreshing={cases.isRefetching}
                onRefresh={() => { void cases.refetch(); }}
                tintColor={colors.textPrimary}
              />
            }
            ListEmptyComponent={
              cases.isPending ? <SkeletonCardList count={3} /> : cases.isError ? (
                <EmptyState
                  compact
                  tone="danger"
                  title="Could not load the packages held at the inspection."
                  message={getUserErrorMessage(cases.error, 'Check the connection and try again.')}
                  actionTitle="Retry"
                  onAction={() => { void cases.refetch(); }}
                />
              ) : (
                <EmptyState compact icon={ClipboardCheck} title="No package is held at the inspection." />
              )
            }
          />
        </>
      )}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    controls: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8 },
    content: { paddingHorizontal: 16, paddingTop: 4, gap: 10, flexGrow: 1 },
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      padding: 14,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    pressed: { opacity: 0.78 },
    body: { flex: 1, minWidth: 0, gap: 4 },
    pill: { flexDirection: 'row', marginTop: 2 },
  });
