import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { Check, Package, ScanLine, Search } from 'lucide-react-native';
import { getUserErrorMessage } from '../../shared/api/client';
import { t } from '../../shared/i18n';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, CurvedChevronDown, CurvedChevronUp, EmptyState, Text, TextField } from '../../shared/ui';
import { SkeletonPulse } from '../../shared/motion';
import { triggerHaptic } from '../../shared/utils/haptics';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { formatPlaceLabel } from '../transport/dispatchData';
import { groupOutboundCandidates } from './inventoryData';
import { loadOutboundPreview, staleOutboundSelections } from './outboundPreparation';
import type { VoucherPreparation } from './voucherPreparation';
import type { ContainerListItem } from '../../shared/api/warehouseApi';

interface Props {
  accountId: string;
  warehouseId: string;
  value: VoucherPreparation;
  onReview: () => void;
  onReadinessChange?: (ready: boolean) => void;
  showReviewAction?: boolean;
  editable?: boolean;
  update: (apply: (value: VoucherPreparation) => VoucherPreparation) => void;
}

export function OutboundVoucherSelection({
  accountId,
  warehouseId,
  value,
  update,
  onReview,
  onReadinessChange,
  showReviewAction = true,
  editable = true,
}: Props) {
  const { styles, colors } = useThemedStyles(createStyles);
  const places = usePlaceDirectory();
  const [search, setSearch] = useState('');
  const [groupMode, setGroupMode] = useState<'shelf' | 'product'>('shelf');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [scanner, setScanner] = useState(false);
  const [notFound, setNotFound] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ['outbound-voucher-preview', accountId, warehouseId],
    queryFn: ({ signal }) => loadOutboundPreview(warehouseId, signal),
    staleTime: 0,
    retry: false,
  });

  // During failure/refetch, stale candidates must not remain selectable.
  const usable = !query.isFetching && !query.isError && !!query.data;
  const candidates = useMemo(() => (usable ? query.data!.items : []), [usable, query.data]);
  const term = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      candidates.filter((item) =>
        !term || [item.barcode, item.productSku, item.productName].some(field => field.toLocaleLowerCase().includes(term)),
      ),
    [candidates, term],
  );

  const shelfLabel = (code: string | null | undefined, endpointCode: string | null | undefined) => {
    const raw = (code && (places.locations.find(loc => loc.code === code)?.name ?? code))
      || (endpointCode && (places.endpoints.find(ep => ep.code === endpointCode)?.name ?? endpointCode))
      || '';
    return formatPlaceLabel(raw, t('Not on a shelf'));
  };

  const groups = useMemo(
    () => groupOutboundCandidates(visible, groupMode, shelfLabel),
    [visible, groupMode, places.locations, places.endpoints],
  );

  const selected = Object.values(value.selected);
  const missing = usable ? staleOutboundSelections(selected, candidates) : [];
  const overLimit = selected.length > 200;
  const ready = usable && selected.length > 0 && !overLimit && missing.length === 0;
  useEffect(() => { onReadinessChange?.(ready); }, [ready, onReadinessChange]);

  const removeMissing = () => {
    if (!missing.length) return;
    triggerHaptic('tap');
    const missingIds = new Set(missing.map(item => item.id));
    update(previous => {
      const next = { ...previous.selected };
      for (const id of missingIds) delete next[id];
      return { ...previous, selected: next };
    });
  };

  const toggleItem = (item: ContainerListItem, force?: boolean) => {
    triggerHaptic('tap');
    update(previous => {
      const next = { ...previous.selected };
      const shouldSelect = force ?? !next[item.id];
      if (!shouldSelect) delete next[item.id];
      else next[item.id] = { id: item.id, barcode: item.barcode, productName: item.productName, productSku: item.productSku, endpointId: item.currentEndpointId! };
      return { ...previous, selected: next };
    });
  };

  const onScanned = (code: string) => {
    setScanner(false);
    const trimmed = code.trim();
    if (!trimmed) return;
    const match = candidates.find(item => item.barcode.toLocaleLowerCase() === trimmed.toLocaleLowerCase());
    if (match) {
      toggleItem(match, true);
      setNotFound(null);
      setSearch('');
    } else {
      setNotFound(t('{code} is not on a shelf ready for outbound.', { code: trimmed }));
    }
  };

  const toggleGroup = (items: ContainerListItem[], selectAll: boolean) => {
    triggerHaptic('tap');
    update(previous => {
      const next = { ...previous.selected };
      for (const item of items) {
        if (selectAll) next[item.id] = { id: item.id, barcode: item.barcode, productName: item.productName, productSku: item.productSku, endpointId: item.currentEndpointId! };
        else delete next[item.id];
      }
      return { ...previous, selected: next };
    });
  };

  const onAccentInk = colors.darkActionText;

  return (
    <View style={styles.root}>
      <View style={styles.searchRow}>
        <TextField
          containerStyle={styles.searchField}
          accessibilityLabel="Search outbound containers"
          placeholder="Barcode, product or SKU"
          value={search}
          onChangeText={setSearch}
          editable={editable}
          showClearButton
          autoCapitalize="none"
          autoCorrect={false}
          leftIcon={<Search size={18} color={colors.textMuted} />}
        />
        <Pressable
          disabled={!editable}
          style={({ pressed }) => [styles.scanButton, !editable && styles.disabled, pressed && editable && styles.pressed]}
          accessibilityRole="button"
          accessibilityState={{ disabled: !editable }}
          accessibilityLabel={t('Scan container barcode')}
          onPress={() => {
            triggerHaptic('tap');
            setScanner(true);
          }}
        >
          <ScanLine size={20} color={colors.textPrimary} />
        </Pressable>
      </View>

      {notFound ? (
        <Text variant="caption" color="dangerText" accessibilityRole="alert">
          {notFound}
        </Text>
      ) : null}

      {usable && candidates.length > 0 ? (
        <View style={styles.groupFilterRow}>
          <Text variant="caption" color="textMuted" style={styles.groupFilterEyebrow}>
            Group by
          </Text>
          <View style={styles.groupFilterPills}>
            {([
              { label: 'By Shelf', value: 'shelf' as const },
              { label: 'By Product', value: 'product' as const },
            ]).map((option) => {
              const active = groupMode === option.value;
              return (
                <Pressable
                  key={option.value}
                  onPress={() => {
                    if (active) return;
                    triggerHaptic('tap');
                    setGroupMode(option.value);
                  }}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active }}
                  style={({ pressed }) => [
                    styles.groupPill,
                    active && styles.groupPillActive,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text
                    variant="caption"
                    fontWeight={active ? '700' : '600'}
                    style={active ? { color: onAccentInk } : { color: colors.textSecondary }}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {query.isPending || query.isFetching ? (
        <SkeletonPulse style={styles.groupedSurface}>
          {[0, 1, 2].map((slot) => (
            <React.Fragment key={slot}>
              {slot > 0 ? <View style={styles.containerDivider} /> : null}
              <View style={styles.skeletonRow}>
                <View style={styles.skeletonCheck} />
                <View style={styles.skeletonTextCol}>
                  <View style={[styles.skeletonBar, styles.skeletonCode]} />
                  <View style={[styles.skeletonBar, styles.skeletonMeta]} />
                </View>
              </View>
            </React.Fragment>
          ))}
        </SkeletonPulse>
      ) : query.isError ? (
        <EmptyState
          compact
          title="Containers Unavailable"
          message={getUserErrorMessage(query.error, 'Refresh to try again.')}
          actionTitle="Retry"
          onAction={() => { void query.refetch(); }}
        />
      ) : !groups.length ? (
        <View style={styles.emptyCanvas}>
          <Package size={36} color={colors.textMuted} />
          <Text variant="headline" style={styles.emptyTitle}>
            {term ? 'No Matching Containers' : 'No Containers On Shelves'}
          </Text>
        </View>
      ) : (
        <View style={styles.groupsStack}>
          {groups.map((group) => {
            const chosenCount = group.items.filter(item => !!value.selected[item.id]).length;
            const all = chosenCount === group.items.length;
            const expanded = term ? true : (expandedGroups[group.key] ?? groups.length <= 2);

            return (
              <View key={group.key} style={styles.groupedSurface}>
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    setExpandedGroups(prev => ({ ...prev, [group.key]: !expanded }));
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ expanded }}
                  accessibilityLabel={`${group.title}, ${group.items.length}`}
                  style={({ pressed }) => [styles.accordionHeader, pressed && styles.rowPressed]}
                >
                  <View style={styles.accordionTitle}>
                    <Text variant="bodyMedium" fontWeight="700" numberOfLines={1}>
                      {group.title}
                    </Text>
                    {group.subtitle ? (
                      <Text variant="code" color="textSecondary" numberOfLines={1}>
                        {group.subtitle}
                      </Text>
                    ) : null}
                  </View>
                  {chosenCount > 0 ? (
                    <View style={styles.countBadgeActive}>
                      <Text variant="caption" fontWeight="700" style={[{ color: onAccentInk }, styles.tabularNums]}>
                        {chosenCount}
                      </Text>
                    </View>
                  ) : null}
                  <Text variant="caption" color="textSecondary" style={styles.tabularNums}>
                    {group.items.length}
                  </Text>
                  {expanded ? <CurvedChevronUp size={15} color={colors.textPrimary} /> : <CurvedChevronDown size={15} color={colors.textPrimary} />}
                </Pressable>

                {expanded ? (
                  <>
                    <View style={styles.groupUtilityRow}>
                      <Pressable
                        disabled={!editable}
                        onPress={() => toggleGroup(group.items, !all)}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={all ? `Clear ${group.title}` : `Select all ${group.title}`}
                        style={({ pressed }) => [styles.groupUtilityBtn, pressed && editable && { opacity: 0.65 }]}
                      >
                        <Text variant="caption" color="textPrimary" fontWeight="600">
                          {all ? 'Clear' : 'Select All'}
                        </Text>
                      </Pressable>
                    </View>

                    {group.items.map((item) => {
                      const checked = !!value.selected[item.id];
                      const place = shelfLabel(item.currentStorageLocationCode, item.currentEndpointCode);
                      const rightMeta = item.currentLevelNo != null
                        ? `${place} · ${t('Level {level}', { level: item.currentLevelNo })}`
                        : place;
                      const detailLine = item.contentsQuantity != null
                        ? `${item.productName} · ${t('Qty {quantity}', { quantity: item.contentsQuantity })}`
                        : item.productName;

                      return (
                        <React.Fragment key={item.id}>
                          <View style={styles.containerDividerWrap}>
                            <View style={styles.containerDivider} />
                          </View>
                          <Pressable
                            disabled={!editable}
                            style={({ pressed }) => [styles.containerRow, checked && styles.containerRowOn, pressed && editable && styles.rowPressed]}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked }}
                            accessibilityLabel={`${item.barcode}, ${item.productName}`}
                            onPress={() => toggleItem(item)}
                          >
                            <View style={[styles.check, checked && styles.checkOn]}>
                              {checked ? <Check size={14} strokeWidth={2.6} color={onAccentInk} /> : null}
                            </View>
                            <View style={styles.containerInfo}>
                              <Text variant="code" fontWeight="700" numberOfLines={1} style={styles.tabularNums}>
                                {item.barcode}
                              </Text>
                              <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                {detailLine}
                              </Text>
                            </View>
                            <Text variant="caption" color="textSecondary" fontWeight="600" numberOfLines={1} style={[styles.placeRight, styles.tabularNums]}>
                              {rightMeta}
                            </Text>
                          </Pressable>
                        </React.Fragment>
                      );
                    })}
                  </>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {overLimit ? (
        <Text variant="caption" color="dangerText" accessibilityRole="alert">
          {t('Select between 1 and 200 unique containers for this voucher.')}
        </Text>
      ) : null}

      {usable && !!missing.length ? (
        <View style={styles.missingBanner}>
          <Text variant="caption" color="dangerText" accessibilityRole="alert">
            {t('{count} selected container(s) no longer match this location preview. Remove or refresh before review.', { count: missing.length })}
          </Text>
          <Button
            title="Remove Unavailable"
            variant="outline"
            size="sm"
            disabled={!editable}
            onPress={removeMissing}
            style={{ alignSelf: 'flex-start' }}
          />
        </View>
      ) : null}
      {showReviewAction ? (
        <Button title="Review Selection" variant="outline" disabled={!editable || !ready} onPress={onReview} />
      ) : null}
      {scanner ? (
        <BarcodeScannerHUD
          visible
          expect={['CONTAINER']}
          title="Scan container barcode"
          manualLabel="Container code"
          placeholder="Scan or type a container code"
          onClose={() => setScanner(false)}
          onScanResult={onScanned}
        />
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  root: { gap: 12 },
  pressed: { opacity: 0.78 },
  rowPressed: { backgroundColor: colors.surfaceSubtle },
  disabled: { opacity: 0.45 },
  tabularNums: { fontVariant: ['tabular-nums'] },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  searchField: { flex: 1 },
  groupFilterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 2,
  },
  groupFilterEyebrow: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '700',
    letterSpacing: 0.7,
    textTransform: 'uppercase',
  },
  groupFilterPills: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  groupPill: {
    minHeight: 30,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  groupPillActive: {
    backgroundColor: colors.darkAction,
    borderColor: colors.darkAction,
  },
  scanButton: {
    width: 48,
    height: 48,
    borderRadius: radii.control,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  groupsStack: { gap: 12 },
  groupedSurface: {
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadows.sm,
  },
  accordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 54,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  accordionTitle: { flex: 1, minWidth: 0, gap: 2 },
  countBadgeActive: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radii.pill,
    backgroundColor: colors.darkAction,
  },
  groupUtilityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    minHeight: 40,
    paddingHorizontal: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.rowSeparator,
    backgroundColor: colors.surfaceSubtle,
  },
  groupUtilityBtn: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  containerDividerWrap: { backgroundColor: colors.surface },
  containerDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
    marginLeft: 46,
  },
  containerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 54,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  containerRowOn: {
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : colors.surfaceSubtle,
  },
  check: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.8,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  checkOn: {
    backgroundColor: colors.darkAction,
    borderColor: colors.darkAction,
  },
  containerInfo: { flex: 1, minWidth: 0, gap: 2 },
  placeRight: { flexShrink: 1, maxWidth: '42%', textAlign: 'right' },
  missingBanner: {
    gap: 8,
    padding: 12,
    borderRadius: radii.md,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  emptyCanvas: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 40,
    paddingHorizontal: 20,
    gap: 8,
  },
  emptyTitle: { marginTop: 4 },
  skeletonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  skeletonCheck: { width: 22, height: 22, borderRadius: 6, backgroundColor: colors.surfaceMuted },
  skeletonTextCol: { flex: 1, gap: 6 },
  skeletonBar: { height: 12, borderRadius: 6, backgroundColor: colors.surfaceMuted },
  skeletonCode: { width: '48%' },
  skeletonMeta: { width: '72%' },
});
