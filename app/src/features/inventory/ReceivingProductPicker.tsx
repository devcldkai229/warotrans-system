import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Check, Search, X } from 'lucide-react-native';
import { useAuth } from '../auth/authContext';
import { ApiError, getUserErrorMessage } from '../../shared/api/client';
import { t } from '../../shared/i18n';
import { createProduct, listProductCategories, listProducts, type ProductItem } from '../../shared/api/warehouseApi';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { Button, CurvedArrowLeft, EmptyState, SharpPlus, Text, TextField } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  buildCreateProductBody,
  lookupReceivingProduct,
  productCreationErrorField,
  validateNewProductInput,
  type NewProductDraft,
} from './productLookup';

interface Props {
  selectedProduct: ProductItem | null;
  initialBarcode: string | null;
  onSelect: (product: ProductItem) => void;
  onClose: () => void;
}

/** Owns the catalog and exact-code lookup; closing the picker cancels its requests. */
export function ReceivingProductPicker({ selectedProduct, initialBarcode, onSelect, onClose }: Props) {
  const { styles, colors } = useThemedStyles(createStyles);
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const scope = useId();
  const [mode, setMode] = useState<'browse' | 'create'>('browse');
  const [search, setSearch] = useState(initialBarcode || '');
  const [serverSearch, setServerSearch] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [lookup, setLookup] = useState(initialBarcode);
  const [newCategoryId, setNewCategoryId] = useState('');
  const [newSku, setNewSku] = useState('');
  const [newName, setNewName] = useState('');
  const [newSupplierBarcode, setNewSupplierBarcode] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: keyof NewProductDraft; message: string } | null>(null);
  const alive = useRef(true);
  const createLock = useRef(false);
  const createController = useRef<AbortController | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      createController.current?.abort();
    };
  }, []);

  const canRead = sessionIs(session, ROLES.everyone);
  const canResolve = canRead && (session?.role === 'STAFF' || session?.role === 'ADMIN');
  const canCreateProduct = sessionIs(session, ROLES.adminOrStaff);
  const categories = useQuery({
    queryKey: ['receiving-product-categories', session?.id],
    queryFn: ({ signal }) => listProductCategories(signal),
    enabled: canRead && (!lookup || mode === 'create'),
  });
  const products = useQuery({
    queryKey: ['receiving-products', session?.id, serverSearch, categoryId],
    queryFn: ({ signal }) => listProducts({ isActive: true, take: 100, search: serverSearch || undefined, categoryId: categoryId || undefined }, signal),
    enabled: canRead && !lookup && mode === 'browse',
    staleTime: 0,
    retry: false,
  });
  const resolved = useQuery({
    // A fresh attempt must not auto-select a cached Product that has since become inactive.
    queryKey: ['receiving-product-lookup', session?.id, scope, lookup],
    queryFn: ({ signal }) => lookupReceivingProduct(lookup!, signal),
    enabled: canResolve && !!lookup && mode === 'browse',
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  useEffect(() => {
    const timer = setTimeout(() => setServerSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    if (mode === 'browse' && lookup && resolved.isSuccess && !resolved.isFetching && resolved.data.kind === 'matched') {
      onSelect(resolved.data.product);
    }
  }, [mode, lookup, resolved.data, resolved.isSuccess, resolved.isFetching, onSelect]);
  useEffect(() => {
    if (mode === 'create' && !newCategoryId && categories.data?.items.length === 1) {
      setNewCategoryId(categories.data.items[0].id);
    }
  }, [mode, newCategoryId, categories.data]);

  const browse = () => {
    createController.current?.abort();
    setMode('browse');
    setLookup(null);
    setSearch('');
    setServerSearch('');
    setCategoryId('');
  };
  const openCreate = (prefillBarcode?: string | null) => {
    const items = categories.data?.items ?? [];
    const defaultCategory = categoryId || (items.length === 1 ? items[0].id : '');
    setNewCategoryId(defaultCategory);
    setNewSku('');
    setNewName('');
    setNewSupplierBarcode(prefillBarcode?.trim() || '');
    setNewDescription('');
    setCreateError(null);
    setFieldError(null);
    setMode('create');
  };
  const retry = () => { if (lookup) void resolved.refetch(); else void products.refetch(); };
  const submitCreate = async () => {
    if (createLock.current || creating || !canCreateProduct) return;
    const draft: NewProductDraft = {
      categoryId: newCategoryId,
      sku: newSku,
      name: newName,
      supplierBarcode: newSupplierBarcode,
      description: newDescription,
    };
    const problem = validateNewProductInput(draft);
    if (problem) {
      setFieldError(problem);
      setCreateError(null);
      return;
    }
    createLock.current = true;
    setCreating(true);
    setFieldError(null);
    setCreateError(null);
    const controller = new AbortController();
    createController.current = controller;
    try {
      const created = await createProduct(buildCreateProductBody(draft), controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      void queryClient.invalidateQueries({ queryKey: ['receiving-products'] });
      onSelect(created);
    } catch (failure) {
      if (!alive.current || controller.signal.aborted) return;
      const target = productCreationErrorField(failure);
      const message = getUserErrorMessage(failure, 'Product could not be created. Check the details and try again.');
      if (target === 'form') {
        setCreateError(message);
      } else {
        setFieldError({ field: target, message });
      }
    } finally {
      createLock.current = false;
      if (alive.current) setCreating(false);
    }
  };
  const error = lookup ? resolved.error : products.error;
  const denied = error instanceof ApiError && [401, 403].includes(error.status);
  const choices = denied ? [] : lookup ? resolved.data?.kind === 'choose' ? resolved.data.products : [] : products.data?.items ?? [];
  const busy = lookup ? resolved.isFetching : products.isFetching || search.trim() !== serverSearch;
  const notFound = error instanceof ApiError && error.status === 404 && error.code === 'product_not_found';
  const multiple = lookup && resolved.data?.kind === 'choose' && resolved.data.reason === 'multiple';

  const canSubmitCreate = !creating && !categories.isPending && Boolean(categories.data?.items.length);
  const categoryItems = categories.data?.items ?? [];
  const renderCatalogSeparator = useCallback(
    () => <View style={styles.rowDivider} />,
    [styles.rowDivider],
  );

  const handleSheetClose = () => {
    if (creating) return;
    if (mode === 'create') {
      createController.current?.abort();
      setMode('browse');
      return;
    }
    onClose();
  };

  return (
    <BottomSheet
      autoHeight
      dismissible={!creating}
      onClose={handleSheetClose}
      accessibilityLabel="product catalog"
    >
      {mode === 'create' ? (
        <View style={styles.sheetWrap}>
          <View style={styles.sheetHeader}>
            <View style={styles.headerLeft}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('Back to product catalog')}
                disabled={creating}
                hitSlop={6}
                onPress={() => {
                  triggerHaptic('tap');
                  createController.current?.abort();
                  setMode('browse');
                }}
                style={({ pressed }) => [styles.circleBtn, pressed && styles.circleBtnPressed]}
              >
                <CurvedArrowLeft size={17} color={colors.textPrimary} />
              </Pressable>
              <Text variant="title" numberOfLines={1} style={styles.headerTitle}>
                New Product
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('Close product catalog')}
              disabled={creating}
              hitSlop={6}
              onPress={() => {
                if (creating) return;
                triggerHaptic('tap');
                onClose();
              }}
              style={({ pressed }) => [styles.circleBtn, pressed && !creating && styles.circleBtnPressed]}
            >
              <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
            </Pressable>
          </View>

          <View style={styles.headerDivider} />

          <ScrollView
            style={styles.catalogList}
            contentContainerStyle={styles.createContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.fieldGroup}>
              <Text variant="label" color="textSecondary">
                Category
              </Text>
              {categories.isPending ? (
                <View style={styles.inlineLoading}>
                  <ActivityIndicator size="small" color={colors.textPrimary} />
                  <Text variant="caption" color="textSecondary">
                    Loading Categories…
                  </Text>
                </View>
              ) : categories.isError ? (
                <View style={styles.inlineErrorBox}>
                  <Text variant="caption" color="dangerText" accessibilityRole="alert">
                    {getUserErrorMessage(categories.error, 'Categories could not be loaded.')}
                  </Text>
                  <Button
                    title="Retry"
                    variant="secondary"
                    size="sm"
                    onPress={() => {
                      void categories.refetch();
                    }}
                  />
                </View>
              ) : !categoryItems.length ? (
                <Text variant="caption" color="dangerText" accessibilityRole="alert">
                  No product categories are available. Ask an admin to create one first.
                </Text>
              ) : (
                <View style={styles.categoryWrap}>
                  {categoryItems.map((category) => {
                    const selected = newCategoryId === category.id;
                    return (
                      <Pressable
                        key={category.id}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: creating }}
                        disabled={creating}
                        onPress={() => {
                          triggerHaptic('tap');
                          setNewCategoryId(category.id);
                          if (fieldError?.field === 'categoryId') setFieldError(null);
                        }}
                        style={({ pressed }) => [
                          styles.createCategoryChip,
                          selected && styles.categorySelected,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text
                          variant="caption"
                          fontWeight={selected ? '600' : '500'}
                          color={selected ? colors.darkActionText : colors.textSecondary}
                        >
                          {category.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              )}
              {fieldError?.field === 'categoryId' ? (
                <Text variant="caption" color="dangerText" accessibilityRole="alert">
                  {t(fieldError.message)}
                </Text>
              ) : null}
            </View>

            <TextField
              label="SKU"
              value={newSku}
              onChangeText={(value) => {
                setNewSku(value);
                if (fieldError?.field === 'sku') setFieldError(null);
                setCreateError(null);
              }}
              placeholder="Enter SKU"
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={100}
              editable={!creating}
              error={fieldError?.field === 'sku' ? t(fieldError.message) : undefined}
            />
            <TextField
              label="Product Name"
              value={newName}
              onChangeText={(value) => {
                setNewName(value);
                if (fieldError?.field === 'name') setFieldError(null);
                setCreateError(null);
              }}
              placeholder="Enter product name"
              maxLength={200}
              editable={!creating}
              error={fieldError?.field === 'name' ? t(fieldError.message) : undefined}
            />
            <TextField
              label="Supplier Barcode (Optional)"
              value={newSupplierBarcode}
              onChangeText={(value) => {
                setNewSupplierBarcode(value);
                if (fieldError?.field === 'supplierBarcode') setFieldError(null);
                setCreateError(null);
              }}
              placeholder="Scan or enter barcode"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={128}
              editable={!creating}
              error={fieldError?.field === 'supplierBarcode' ? t(fieldError.message) : undefined}
            />
            <TextField
              label="Description (Optional)"
              value={newDescription}
              onChangeText={(value) => {
                setNewDescription(value);
                if (fieldError?.field === 'description') setFieldError(null);
                setCreateError(null);
              }}
              placeholder="Optional notes"
              maxLength={500}
              editable={!creating}
              error={fieldError?.field === 'description' ? t(fieldError.message) : undefined}
            />
            {createError ? (
              <View style={styles.inlineErrorBox}>
                <Text variant="body" color="dangerText" accessibilityRole="alert">
                  {createError}
                </Text>
              </View>
            ) : null}
          </ScrollView>

          <View style={styles.stickyFooter}>
            <Button
              title="Create Product"
              fullWidth
              loading={creating}
              disabled={!canSubmitCreate}
              onPress={() => {
                void submitCreate();
              }}
            />
          </View>
        </View>
      ) : (
        <View style={styles.sheetWrap}>
          <View style={styles.sheetHeader}>
            <Text variant="title" numberOfLines={1} style={styles.headerTitle}>
              Select Product
            </Text>
            <View style={styles.headerActions}>
              {canCreateProduct ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('Create new product')}
                  hitSlop={6}
                  onPress={() => {
                    triggerHaptic('tap');
                    openCreate(lookup);
                  }}
                  style={({ pressed }) => [styles.newProductPill, pressed && styles.pressed]}
                >
                  <SharpPlus size={14} color={colors.darkActionText} />
                  <Text variant="caption" fontWeight="600" color={colors.darkActionText}>
                    New
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('Close product catalog')}
                hitSlop={6}
                onPress={() => {
                  triggerHaptic('tap');
                  onClose();
                }}
                style={({ pressed }) => [styles.circleBtn, pressed && styles.circleBtnPressed]}
              >
                <X size={16} strokeWidth={2.2} color={colors.foregroundStrong} />
              </Pressable>
            </View>
          </View>

          <View style={styles.sheetSearch}>
            <TextField
              accessibilityLabel="Search product catalog"
              value={search}
              onChangeText={(value) => {
                setSearch(value);
                setLookup(null);
                if (!value.trim()) setServerSearch('');
              }}
              placeholder="Search by name or SKU"
              fieldStyle={styles.searchField}
              inputStyle={styles.searchInput}
              autoCapitalize="none"
              autoCorrect={false}
              showClearButton
              leftIcon={<Search size={16} color={colors.textMuted} />}
              onSubmitEditing={() => setServerSearch(search.trim())}
            />
          </View>

          {!lookup && categoryItems.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.categoryScroll}
              contentContainerStyle={styles.categoryRow}
            >
              {[{ id: '', name: 'All' }, ...categoryItems].map((category) => {
                const selected = categoryId === category.id;
                return (
                  <Pressable
                    key={category.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    hitSlop={{ top: 6, bottom: 6 }}
                    onPress={() => {
                      triggerHaptic('tap');
                      setCategoryId(category.id);
                    }}
                    style={({ pressed }) => [
                      styles.categoryChip,
                      selected && styles.categorySelected,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text
                      variant="caption"
                      fontWeight={selected ? '600' : '500'}
                      color={selected ? colors.darkActionText : colors.textSecondary}
                    >
                      {category.name}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          <View style={styles.headerDivider} />

          {!canRead ? (
            <View style={styles.emptyWrap}>
              <EmptyState compact title="Catalog Unavailable" message="Your account cannot access products." />
            </View>
          ) : lookup && !canResolve ? (
            <View style={styles.emptyWrap}>
              <EmptyState
                compact
                title="Lookup Unavailable"
                message="Your account cannot look up product codes."
                actionTitle="Browse Catalog"
                onAction={browse}
              />
            </View>
          ) : (
            <FlatList
              style={styles.catalogList}
              contentContainerStyle={styles.catalogContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              data={choices}
              keyExtractor={(item) => item.id}
              ItemSeparatorComponent={renderCatalogSeparator}
              ListHeaderComponent={
                error && choices.length ? (
                  <View style={styles.listNoticeWrap}>
                    <EmptyState compact title="Could Not Refresh Products" actionTitle="Retry" onAction={retry} />
                  </View>
                ) : lookup && resolved.data?.kind === 'choose' ? (
                  <View style={styles.lookupNotice}>
                    <Text variant="bodyMedium" fontWeight="600">
                      {multiple ? 'Multiple matching products' : 'Confirm product'}
                    </Text>
                    <Text variant="caption" color="textSecondary">
                      {multiple ? 'Select the correct product.' : 'Choose a product or refine your search.'}
                    </Text>
                    <Button title="Browse Catalog" variant="secondary" size="sm" onPress={browse} />
                  </View>
                ) : busy && choices.length ? (
                  <View style={styles.refreshRow}>
                    <ActivityIndicator size="small" color={colors.textSecondary} accessibilityLabel={t('Refreshing products')} />
                  </View>
                ) : undefined
              }
              renderItem={({ item }) => {
                const isSelected = selectedProduct?.id === item.id;
                const isDisabled = busy || !!error || !item.isActive;
                return (
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected, disabled: isDisabled }}
                    accessibilityLabel={`${item.name}, ${item.sku}`}
                    disabled={isDisabled}
                    onPress={() => {
                      triggerHaptic('tap');
                      onSelect(item);
                    }}
                    style={({ pressed }) => [
                      styles.catalogRow,
                      isSelected && styles.catalogSelected,
                      pressed && !isDisabled && styles.catalogPressed,
                      isDisabled && styles.disabled,
                    ]}
                  >
                    <View style={[styles.rowIcon, isSelected && styles.rowIconSelected]}>
                      <Box
                        size={18}
                        strokeWidth={1.85}
                        color={isSelected ? colors.textPrimary : colors.textSecondary}
                      />
                    </View>
                    <View style={styles.flex}>
                      <Text variant="bodyMedium" fontWeight="600" numberOfLines={1}>
                        {item.name}
                      </Text>
                      <Text variant="code" color="textSecondary" numberOfLines={1} style={styles.tabularNums}>
                        {item.sku}
                      </Text>
                    </View>
                    {isSelected ? <Check size={18} strokeWidth={2.3} color={colors.textPrimary} /> : null}
                  </Pressable>
                );
              }}
              ListEmptyComponent={
                busy ? (
                  <View style={styles.loadingState}>
                    <ActivityIndicator color={colors.textSecondary} />
                    <Text variant="caption" color="textSecondary" textAlign="center">
                      {lookup ? 'Looking Up Product…' : 'Loading Products…'}
                    </Text>
                  </View>
                ) : (
                  <View style={styles.emptyWrap}>
                    <EmptyState
                      compact
                      title={
                        notFound
                          ? 'No matching product'
                          : error
                            ? lookup
                              ? 'Lookup Unavailable'
                              : 'Catalog Unavailable'
                            : lookup
                              ? 'Refine Your Search'
                              : 'No products found'
                      }
                      message={
                        notFound
                          ? 'Check the barcode or choose from the catalog.'
                          : error
                            ? getUserErrorMessage(error, 'Products could not be loaded.')
                            : undefined
                      }
                      actionTitle={notFound || (lookup && !error) ? 'Browse Catalog' : error ? 'Retry' : undefined}
                      onAction={notFound || (lookup && !error) ? browse : retry}
                    />
                    {canCreateProduct && (!error || notFound) ? (
                      <Button
                        title="Create New Product"
                        icon={SharpPlus}
                        variant="secondary"
                        size="sm"
                        onPress={() => openCreate(lookup)}
                      />
                    ) : null}
                  </View>
                )
              }
              ListFooterComponent={
                !lookup && products.data && products.data.total > products.data.items.length ? (
                  <Text variant="caption" color="textSecondary" style={styles.listFooterHint}>
                    Refine your search to see more products.
                  </Text>
                ) : undefined
              }
            />
          )}
        </View>
      )}
    </BottomSheet>
  );
}

const createStyles = (colors: ThemeColors, _shadows: unknown, isDark: boolean) =>
  StyleSheet.create({
    sheetWrap: { flexShrink: 1 },
    flex: { flex: 1, minWidth: 0, gap: 2 },
    tabularNums: { fontVariant: ['tabular-nums'] },
    sheetHeader: {
      paddingHorizontal: 20,
      paddingTop: 2,
      paddingBottom: 12,
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 },
    headerTitle: { flexShrink: 1 },
    headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    headerDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    circleBtn: {
      width: 32,
      height: 32,
      borderRadius: radii.full,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    circleBtnPressed: { opacity: 0.72, transform: [{ scale: 0.94 }] },
    newProductPill: {
      height: 32,
      paddingHorizontal: 12,
      borderRadius: radii.pill,
      backgroundColor: colors.darkAction,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    pressed: { opacity: 0.76 },
    sheetSearch: { paddingHorizontal: 20, paddingBottom: 10 },
    searchField: {
      minHeight: 42,
      backgroundColor: colors.surfaceSubtle,
      borderColor: 'transparent',
      borderRadius: radii.md,
      borderCurve: 'continuous',
    },
    searchInput: { paddingVertical: 8 },
    categoryScroll: { flexGrow: 0 },
    categoryRow: { paddingHorizontal: 20, gap: 8, paddingBottom: 12 },
    categoryChip: {
      minHeight: 32,
      paddingHorizontal: 13,
      paddingVertical: 5,
      justifyContent: 'center',
      borderRadius: radii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
    },
    createCategoryChip: {
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 9,
      justifyContent: 'center',
      borderRadius: radii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
    },
    categoryWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    categorySelected: { backgroundColor: colors.darkAction, borderColor: colors.darkAction },
    catalogList: { flexGrow: 0, flexShrink: 1 },
    catalogContent: { paddingBottom: 16, minHeight: 168 },
    createContent: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 20, gap: 14 },
    stickyFooter: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 2,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: colors.surface,
    },
    fieldGroup: { gap: 8 },
    inlineLoading: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36 },
    inlineErrorBox: {
      padding: 12,
      gap: 8,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.dangerBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder,
    },
    emptyWrap: { paddingHorizontal: 20, paddingVertical: 20, gap: 12, alignItems: 'center' },
    loadingState: { paddingVertical: 28, alignItems: 'center', gap: 10 },
    refreshRow: { paddingVertical: 8, alignItems: 'center' },
    listNoticeWrap: { paddingHorizontal: 20, paddingVertical: 12 },
    listFooterHint: { paddingHorizontal: 20, paddingTop: 12, textAlign: 'center' },
    catalogRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 60,
      paddingHorizontal: 20,
      paddingVertical: 11,
      backgroundColor: colors.surface,
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 68,
    },
    catalogSelected: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : colors.surfaceSubtle,
    },
    catalogPressed: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.1)' : colors.surfaceMuted,
    },
    rowIcon: {
      width: 36,
      height: 36,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    rowIconSelected: { backgroundColor: colors.surface },
    lookupNotice: { paddingHorizontal: 20, paddingVertical: 14, gap: 8 },
    disabled: { opacity: 0.45 },
  });
