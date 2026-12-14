import React, { useEffect, useRef, useState } from 'react';
import {
  BackHandler,
  KeyboardAvoidingView,
  LayoutAnimation,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  type TextStyle,
  View,
} from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { CheckCircle2, Package, Printer, ScanLine } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import {
  Button,
  CurvedChevronDown,
  CurvedChevronRight,
  CurvedChevronUp,
  EmptyState,
  ReceiptSeam,
  ScreenHeader,
  SegmentedControl,
  SharpMinus,
  SharpPlus,
  Text,
} from '../../shared/ui';
import { EASE_OUT, SPRING_POP, useReducedMotionPreference } from '../../shared/motion';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import {
  ApiError,
  createContainerBatch,
  getOperatingContext,
  issueContainerLabels,
  type ProductItem,
} from '../../shared/api';
import { Scanner } from '../../shared/scan/Scanner';
import { containerLabels, printLabels } from '../../shared/scan/printLabels';
import { getUserErrorMessage } from '../../shared/api/client';
import { toast } from '../../shared/context/ToastContext';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { getLocale, t } from '../../shared/i18n';
import { triggerHaptic } from '../../shared/utils/haptics';
import { ReceivingProductPicker } from './ReceivingProductPicker';
import { batchTotal, buildContainerBatchBody, createBatchRequestId, newBatchGroup } from './inboundBatch';
import { contentsQuantity } from './voucherPreparation';

type Scan = 'product' | 'package' | null;

const webNoOutline: TextStyle | undefined =
  Platform.OS === 'web' ? ({ outlineStyle: 'none', outlineWidth: 0 } as unknown as TextStyle) : undefined;

function CreatedHeroBadge({ colors }: { colors: ThemeColors }) {
  const reducedMotion = useReducedMotionPreference();
  const badgeScale = useSharedValue(reducedMotion ? 1 : 0.72);
  const haloScale = useSharedValue(1);
  const haloOpacity = useSharedValue(reducedMotion ? 0 : 0.32);

  useEffect(() => {
    if (reducedMotion) {
      badgeScale.value = 1;
      haloOpacity.value = 0;
      return;
    }
    badgeScale.value = withSpring(1, SPRING_POP);
    haloScale.value = withTiming(1.75, { duration: 640, easing: EASE_OUT });
    haloOpacity.value = withTiming(0, { duration: 640, easing: EASE_OUT });
  }, [reducedMotion, badgeScale, haloScale, haloOpacity]);

  const badgeStyle = useAnimatedStyle(
    () => ({ transform: [{ scale: badgeScale.value }] }),
    Platform.OS === 'web' ? [badgeScale] : undefined,
  );
  const haloStyle = useAnimatedStyle(
    () => ({ opacity: haloOpacity.value, transform: [{ scale: haloScale.value }] }),
    Platform.OS === 'web' ? [haloOpacity, haloScale] : undefined,
  );

  return (
    <View style={badgeLayout.slot}>
      <Animated.View
        pointerEvents="none"
        style={[badgeLayout.halo, { borderColor: colors.success }, haloStyle]}
      />
      <Animated.View
        style={[
          badgeLayout.circle,
          { backgroundColor: colors.successBg, borderColor: colors.successBorder },
          badgeStyle,
        ]}
      >
        <CheckCircle2 size={24} color={colors.successText} strokeWidth={2.2} />
      </Animated.View>
    </View>
  );
}

const badgeLayout = StyleSheet.create({
  slot: { width: 52, height: 52, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  halo: { position: 'absolute', width: 50, height: 50, borderRadius: 25, borderWidth: 1.5 },
  circle: {
    width: 50,
    height: 50,
    borderRadius: 25,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

function formatCompactQty(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

/**
 * Create containers and put a product in them: scan (or type) the product barcode or pick it from the catalog, scan the
 * supplier's package barcode when there is one, choose how many containers, create. The system gives each container its
 * code (C + ddMMyy + number) to stick on it, and holds the quantity of goods given here. "New Inbound Voucher" takes the
 * containers just made onto the voucher. Camera scanning is the scanner screen's job; it also takes a typed code.
 */
export function CreateContainerScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { goBack, replace } = useNavigation();
  const { session } = useAuth();
  const insets = useSafeAreaInsets();
  const client = useQueryClient();
  const operating = useQuery({ queryKey: ['operating-context'], queryFn: () => getOperatingContext(), retry: 1 });
  const [product, setProduct] = useState<ProductItem | null>(null);
  const [picker, setPicker] = useState<{ barcode: string | null } | null>(null);
  const [scan, setScan] = useState<Scan>(null);
  const [packageBarcode, setPackageBarcode] = useState('');
  const [showSupplierField, setShowSupplierField] = useState(false);
  const [count, setCount] = useState('1');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [perBox, setPerBox] = useState('');
  const [created, setCreated] = useState<{
    codes: string[];
    ids: string[];
    product: ProductItem;
    quantityPerBox: number;
  } | null>(null);
  const [mode, setMode] = useState<'new' | 'labels'>('new');
  const [labelScanner, setLabelScanner] = useState(false);
  const [claimed, setClaimed] = useState<{ code: string; id: string }[]>([]);
  const [showBlankPrint, setShowBlankPrint] = useState(false);
  const [blankCount, setBlankCount] = useState('24');
  const [printing, setPrinting] = useState(false);
  const unitsInputRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const lock = useRef(false);
  const printLock = useRef(false);
  const aliveRef = useRef(true);
  const pendingPickerBarcodeRef = useRef<string | null>(null);
  const batchRequestRef = useRef<{ fingerprint: string; requestId: string }>({
    fingerprint: '',
    requestId: '',
  });
  const allowed = sessionIs(session, ROLES.adminOrStaff);
  const number = Math.min(200, Number.parseInt(count, 10) || 0);
  const setNumber = (next: number) => setCount(String(Math.max(1, Math.min(200, next))));
  const blankNumber = Math.max(1, Math.min(200, Number.parseInt(blankCount, 10) || 0));
  const quantity = contentsQuantity(perBox);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android' || (!pending && !printing)) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [pending, printing]);

  const flushPendingPicker = () => {
    const code = pendingPickerBarcodeRef.current;
    if (code === null) return;
    pendingPickerBarcodeRef.current = null;
    if (aliveRef.current) setPicker({ barcode: code });
  };

  const onScanned = (code: string) => {
    const value = code.trim();
    const target = scan;
    setScan(null);
    if (!value) return;
    triggerHaptic('success');
    if (target === 'product') {
      if (Platform.OS === 'ios') {
        pendingPickerBarcodeRef.current = value;
      } else {
        setPicker({ barcode: value });
      }
    } else {
      setShowSupplierField(true);
      setPackageBarcode(value.slice(0, 128));
    }
  };

  const create = async () => {
    if (lock.current || !product || !operating.data || number < 1) return;
    if (quantity === null) {
      setError(t('Enter how many goods each container holds.'));
      return;
    }
    lock.current = true;
    setPending(true);
    setError(null);
    try {
      const group = {
        ...newBatchGroup([], String(number), perBox.trim()),
        product: packageBarcode.trim() ? { ...product, supplierBarcode: packageBarcode.trim() } : product,
      };
      const fingerprint = JSON.stringify([
        operating.data.warehouse.id,
        product.id,
        packageBarcode.trim(),
        number,
        perBox.trim(),
      ]);
      if (batchRequestRef.current.fingerprint !== fingerprint || !batchRequestRef.current.requestId) {
        batchRequestRef.current = { fingerprint, requestId: createBatchRequestId() };
      }
      const body = buildContainerBatchBody(
        operating.data.warehouse.id,
        batchRequestRef.current.requestId,
        batchTotal([group]),
        [group],
      );
      const result = await createContainerBatch(body);
      if (!aliveRef.current) return;
      batchRequestRef.current = { fingerprint: '', requestId: '' };
      triggerHaptic('success');
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inbound-awaiting-containers'] });
      setCreated({
        codes: result.items.map(item => item.barcode),
        ids: result.items.map(item => item.id),
        product,
        quantityPerBox: quantity,
      });
    } catch (failure) {
      if (!aliveRef.current) return;
      setError(getUserErrorMessage(failure, 'The containers could not be created.'));
    } finally {
      lock.current = false;
      if (aliveRef.current) setPending(false);
    }
  };

  const reset = () => {
    batchRequestRef.current = { fingerprint: '', requestId: '' };
    setCreated(null);
    setProduct(null);
    setPackageBarcode('');
    setShowSupplierField(false);
    setCount('1');
    setPerBox('');
    setError(null);
    setClaimed([]);
  };

  // A pre-printed label scanned while a product is chosen becomes that container (the server checks the label).
  const claimLabel = async (label: string) => {
    if (!product || !operating.data) return { ok: false, message: t('Choose the product first.') };
    if (quantity === null) return { ok: false, message: t('Enter how many goods each container holds.') };
    const group = {
      ...newBatchGroup([], '1', perBox.trim()),
      product: packageBarcode.trim() ? { ...product, supplierBarcode: packageBarcode.trim() } : product,
    };
    try {
      const body = {
        ...buildContainerBatchBody(operating.data.warehouse.id, createBatchRequestId(), '1', [group]),
        labelBarcode: label,
      };
      const result = await createContainerBatch(body);
      if (aliveRef.current) {
        setClaimed(previous => [{ code: label, id: result.items[0]?.id ?? '' }, ...previous]);
      }
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inbound-awaiting-containers'] });
      return { ok: true, message: t('Now holds {product}', { product: product.name }) };
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : null;
      return {
        ok: false,
        message:
          code === 'label_already_used'
            ? t('Already on a container')
            : code === 'label_not_issued'
              ? t('Not a WaroTrans label')
              : getUserErrorMessage(failure, 'Could not use this label.'),
      };
    }
  };

  const printBlank = async () => {
    if (printLock.current) return;
    printLock.current = true;
    const amount = Math.max(1, Math.min(200, Number.parseInt(blankCount, 10) || 0));
    setPrinting(true);
    setError(null);
    try {
      const { codes } = await issueContainerLabels(amount);
      if (!aliveRef.current) return;
      await printLabels(
        containerLabels(codes, 'WaroTrans', new Date().toLocaleDateString(getLocale())),
        t('{count} container labels', { count: codes.length }),
      );
    } catch (failure) {
      if (!aliveRef.current) return;
      setError(getUserErrorMessage(failure, 'The labels could not be printed.'));
    } finally {
      printLock.current = false;
      if (aliveRef.current) setPrinting(false);
    }
  };

  if (!allowed) {
    return (
      <View style={styles.screen}>
        <ScreenHeader title="Create Containers" canGoBack onBack={goBack} />
        <EmptyState title="Not Allowed" message="Your account cannot create containers." />
      </View>
    );
  }

  if (created) {
    const totalGoods = created.codes.length * created.quantityPerBox;
    return (
      <View style={styles.screen}>
        <ScreenHeader
          title="Containers Created"
          subtitle={operating.data?.warehouse.name}
          canGoBack
          onBack={goBack}
        />
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 24) }]}
        >
          {/* Electronic Container Issue Receipt */}
          <View style={styles.receiptCard}>
            <View style={[styles.receiptAccentBar, { backgroundColor: colors.success }]} />

            <View style={styles.doneHero}>
              <CreatedHeroBadge colors={colors} />
              <Text variant="caption" color="successText" style={styles.receiptEyebrow}>
                Containers Issued
              </Text>
              <Text display="bold" style={[styles.doneCountDisplay, styles.tabularNums]}>
                {t('{count} containers created', { count: created.codes.length })}
              </Text>
              <Text variant="bodyMedium" color="textSecondary" numberOfLines={2} textAlign="center">
                {created.product.name} · {created.product.sku}
              </Text>

              <View style={styles.kpiStrip}>
                <View style={styles.kpiCell}>
                  <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                    Containers
                  </Text>
                  <Text variant="bodyMedium" display="bold" style={styles.tabularNums}>
                    {created.codes.length}
                  </Text>
                </View>
                <View style={styles.kpiDivider} />
                <View style={styles.kpiCell}>
                  <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                    Per box
                  </Text>
                  <Text variant="bodyMedium" display="bold" style={styles.tabularNums}>
                    {formatCompactQty(created.quantityPerBox)}
                  </Text>
                </View>
                <View style={styles.kpiDivider} />
                <View style={styles.kpiCell}>
                  <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                    Total units
                  </Text>
                  <Text variant="bodyMedium" display="bold" style={styles.tabularNums}>
                    {formatCompactQty(totalGoods)}
                  </Text>
                </View>
              </View>
            </View>

            <ReceiptSeam />

            <View style={styles.receiptManifestHeader}>
              <Text variant="caption" color="textMuted" style={styles.sectionEyebrow}>
                Issued Codes
              </Text>
              <Text mono color="textSecondary" style={[styles.manifestCount, styles.tabularNums]}>
                {created.codes.length}
              </Text>
            </View>

            {created.codes.map((code, index) => (
              <React.Fragment key={code}>
                {index > 0 ? <View style={styles.insetDivider} /> : null}
                <View style={styles.codeRow}>
                  <Text mono color="textMuted" style={[styles.indexCol, styles.tabularNums]}>
                    {String(index + 1).padStart(2, '0')}
                  </Text>
                  <Text variant="code" fontWeight="700" selectable style={[styles.codeText, styles.tabularNums]}>
                    {code}
                  </Text>
                  <Pressable
                    style={({ pressed }) => [styles.printIconBtn, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel={t('Print label for {code}', { code })}
                    onPress={() => {
                      triggerHaptic('tap');
                      void printLabels(containerLabels([code], created.product.name, created.product.sku), code).catch(
                        () => {
                          toast.error(t('Could not open the print dialog.'));
                        },
                      );
                    }}
                  >
                    <Printer size={16} color={colors.textPrimary} />
                  </Pressable>
                </View>
              </React.Fragment>
            ))}
          </View>

          <View style={styles.doneActions}>
            <Button
              title="New Inbound Voucher"
              fullWidth
              onPress={() => replace('stock_voucher_create', { voucherType: 'INBOUND', containerIds: created.ids })}
            />
            <Button
              title="Print All Labels"
              icon={Printer}
              variant="secondary"
              fullWidth
              onPress={() => {
                void printLabels(
                  containerLabels(created.codes, created.product.name, created.product.sku),
                  created.product.name,
                ).catch(() => {
                  toast.error(t('Could not open the print dialog.'));
                });
              }}
            />
            <Button title="Create More" icon={SharpPlus} variant="ghost" fullWidth onPress={reset} />
          </View>
        </ScrollView>
      </View>
    );
  }

  const canCreateNew = Boolean(product && number >= 1 && quantity !== null && operating.data && !pending);
  const labelScanReady = Boolean(product && quantity !== null && operating.data);
  const supplierExpanded = showSupplierField || Boolean(packageBarcode);
  const footerHint = !operating.data
    ? null
    : !product && quantity === null
      ? 'Select a product and enter units per container.'
      : !product
        ? 'Select a product to continue.'
        : quantity === null
          ? 'Enter units per container to continue.'
          : mode === 'new' && number < 1
            ? 'Enter at least 1 container.'
            : null;

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title="Create Containers"
        subtitle={
          operating.data?.warehouse.name ||
          (operating.isPending ? 'Loading Warehouse…' : undefined)
        }
        canGoBack
        onBack={() => {
          if (pending || printing) return;
          goBack();
        }}
      />
      <KeyboardAvoidingView
        style={styles.flexOne}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + 56 : 0}
      >
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={operating.isRefetching}
              onRefresh={() => {
                triggerHaptic('tap');
                void operating.refetch();
              }}
              tintColor={colors.textPrimary}
            />
          }
        >
          {operating.isError ? (
            <EmptyState
              compact
              tone="danger"
              title="Warehouse Unavailable"
              message={getUserErrorMessage(operating.error, 'The warehouse could not be loaded.')}
              actionTitle="Retry"
              onAction={() => {
                void operating.refetch();
              }}
            />
          ) : null}

          <SegmentedControl
            value={mode}
            onChange={(value) => {
              triggerHaptic('tap');
              setMode(value);
              setError(null);
            }}
            accessibilityLabel="How to get container codes"
            options={[
              { label: 'New Codes', value: 'new' },
              { label: 'Pre-printed Labels', value: 'labels' },
            ]}
          />

          {/* Block 1: Unified Product Selector (Catalog row + Quick Scan trigger) */}
          <View style={styles.sectionBlock}>
            <Text variant="caption" color="textMuted" style={styles.sectionEyebrow}>
              Product
            </Text>
            <View style={styles.productSurface}>
              <Pressable
                style={({ pressed }) => [styles.productMain, pressed && styles.rowPressed]}
                onPress={() => {
                  triggerHaptic('tap');
                  setPicker({ barcode: null });
                }}
                accessibilityRole="button"
                accessibilityLabel={product ? 'Change product' : 'Choose from catalog'}
              >
                <View style={[styles.productIcon, product && styles.productIconSelected]}>
                  <Package size={18} color={product ? colors.primaryText : colors.textSecondary} strokeWidth={2} />
                </View>
                <View style={styles.productMeta}>
                  {product ? (
                    <>
                      <Text variant="bodyMedium" fontWeight="700" numberOfLines={1}>
                        {product.name}
                      </Text>
                      <Text variant="code" color="textSecondary" numberOfLines={1}>
                        {product.sku}
                        {product.supplierBarcode ? ` · ${product.supplierBarcode}` : ''}
                      </Text>
                    </>
                  ) : (
                    <>
                      <Text variant="bodyMedium" fontWeight="600" numberOfLines={1}>
                        Select product
                      </Text>
                      <Text variant="caption" color="textSecondary" numberOfLines={1}>
                        Browse catalog or scan barcode
                      </Text>
                    </>
                  )}
                </View>
                <CurvedChevronRight size={15} color={colors.textPrimary} />
              </Pressable>

              <View style={styles.productVertDivider} />

              <Pressable
                style={({ pressed }) => [styles.productScanBtn, pressed && styles.rowPressed]}
                onPress={() => {
                  triggerHaptic('tap');
                  setScan('product');
                }}
                accessibilityRole="button"
                accessibilityLabel="Scan product barcode"
              >
                <ScanLine size={19} color={colors.textPrimary} strokeWidth={2} />
              </Pressable>
            </View>
          </View>

          {/* Block 2: Compact iOS-Style Inline Details Card */}
          <View style={styles.sectionBlock}>
            <Text variant="caption" color="textMuted" style={styles.sectionEyebrow}>
              Details
            </Text>
            <View style={styles.groupedSurface}>
              <View style={styles.inlineRowWrap}>
                <Pressable
                  style={({ pressed }) => [styles.inlineRow, pressed && styles.rowPressed]}
                  onPress={() => unitsInputRef.current?.focus()}
                  accessible={false}
                >
                  <Text variant="bodyMedium" fontWeight="600" style={styles.inlineLabel}>
                    Units / container
                  </Text>
                  <TextInput
                    ref={unitsInputRef}
                    style={[
                      styles.inlineValueInput,
                      styles.tabularNums,
                      perBox ? styles.inlineValueFilled : styles.inlineValueEmpty,
                      !!perBox && quantity === null && styles.inlineValueError,
                      webNoOutline,
                    ]}
                    value={perBox}
                    onChangeText={(text) => setPerBox(text.replace(/[^0-9.,]/g, '').slice(0, 16))}
                    placeholder={t('Enter qty')}
                    placeholderTextColor={colors.textMuted}
                    keyboardType="decimal-pad"
                    returnKeyType="done"
                    selectTextOnFocus
                    accessibilityLabel="Goods per container"
                  />
                </Pressable>
                {!!perBox && quantity === null ? (
                  <Text variant="caption" color="dangerText" style={styles.inlineValidation}>
                    Enter a quantity greater than zero.
                  </Text>
                ) : null}
              </View>

              {mode === 'new' ? (
                <>
                  <View style={styles.insetDivider} />
                  <View style={styles.inlineRow}>
                    <Text variant="bodyMedium" fontWeight="600" style={styles.inlineLabel}>
                      Containers
                    </Text>
                    <View style={styles.compactStepper}>
                      <Pressable
                        style={({ pressed }) => [
                          styles.stepperBtn,
                          number <= 1 && styles.disabled,
                          pressed && styles.pressed,
                        ]}
                        hitSlop={6}
                        disabled={number <= 1}
                        onPress={() => {
                          triggerHaptic('tap');
                          setNumber(number - 1);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel="Fewer"
                      >
                        <SharpMinus size={16} color={number <= 1 ? colors.textMuted : colors.textPrimary} />
                      </Pressable>
                      <TextInput
                        style={[styles.stepperValue, styles.tabularNums]}
                        value={count}
                        onChangeText={(text) => {
                          const digits = text.replace(/[^0-9]/g, '').slice(0, 3);
                          if (!digits) {
                            setCount('');
                            return;
                          }
                          const parsed = Number.parseInt(digits, 10);
                          setCount(String(Math.min(200, parsed)));
                        }}
                        keyboardType="number-pad"
                        selectTextOnFocus
                        accessibilityLabel={t('Number of containers')}
                      />
                      <Pressable
                        style={({ pressed }) => [
                          styles.stepperBtn,
                          number >= 200 && styles.disabled,
                          pressed && styles.pressed,
                        ]}
                        hitSlop={6}
                        disabled={number >= 200}
                        onPress={() => {
                          triggerHaptic('tap');
                          setNumber(number + 1);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel="More"
                      >
                        <SharpPlus size={16} color={number >= 200 ? colors.textMuted : colors.textPrimary} />
                      </Pressable>
                    </View>
                  </View>
                </>
              ) : null}

              <View style={styles.insetDivider} />

              <Pressable
                style={({ pressed }) => [styles.optionalHeader, pressed && styles.rowPressed]}
                onPress={() => {
                  triggerHaptic('tap');
                  if (Platform.OS !== 'web') {
                    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                  }
                  setShowSupplierField(value => !value);
                }}
                accessibilityRole="button"
                accessibilityState={{ expanded: supplierExpanded }}
              >
                <Text variant="bodyMedium" fontWeight="600" style={styles.inlineLabel}>
                  Supplier package
                </Text>
                <View style={styles.optionalRight}>
                  {packageBarcode ? (
                    <Text variant="code" color="textSecondary" numberOfLines={1} style={styles.optionalPreview}>
                      {packageBarcode}
                    </Text>
                  ) : (
                    <Text variant="caption" color="textMuted">
                      Optional
                    </Text>
                  )}
                  {supplierExpanded ? (
                    <CurvedChevronUp size={14} color={colors.textSecondary} />
                  ) : (
                    <CurvedChevronDown size={14} color={colors.textSecondary} />
                  )}
                </View>
              </Pressable>

              {supplierExpanded ? (
                <View style={styles.optionalBody}>
                  <View style={styles.inputRow}>
                    <TextInput
                      style={styles.rowInput}
                      value={packageBarcode}
                      onChangeText={setPackageBarcode}
                      placeholder={t('Package barcode')}
                      placeholderTextColor={colors.textMuted}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      maxLength={128}
                      accessibilityLabel={t('Supplier package barcode')}
                    />
                    <Pressable
                      style={({ pressed }) => [styles.scanSmall, pressed && styles.pressed]}
                      onPress={() => {
                        triggerHaptic('tap');
                        setScan('package');
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="Scan package barcode"
                    >
                      <ScanLine size={18} color={colors.textPrimary} />
                    </Pressable>
                  </View>
                </View>
              ) : null}
            </View>
          </View>

          {/* Block 3a: Scanned Containers List in Pre-printed Labels Mode */}
          {mode === 'labels' && claimed.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text variant="caption" color="textMuted" style={[styles.sectionEyebrow, styles.tabularNums]}>
                {t('Scanned ({count})', { count: claimed.length })}
              </Text>
              <View style={styles.groupedSurface}>
                {claimed.map((item, index) => (
                  <React.Fragment key={item.code}>
                    {index > 0 ? <View style={styles.insetDivider} /> : null}
                    <View style={styles.claimedRow}>
                      <CheckCircle2 size={16} color={colors.success} />
                      <Text variant="code" fontWeight="700" style={[styles.codeText, styles.tabularNums]}>
                        {item.code}
                      </Text>
                    </View>
                  </React.Fragment>
                ))}
              </View>
              <Pressable
                style={({ pressed }) => [styles.secondaryActionBtn, pressed && styles.rowPressed]}
                accessibilityRole="button"
                accessibilityLabel="New Inbound Voucher"
                onPress={() => {
                  triggerHaptic('tap');
                  replace('stock_voucher_create', {
                    voucherType: 'INBOUND',
                    containerIds: claimed.map(item => item.id).filter(Boolean),
                  });
                }}
              >
                <Text variant="bodyMedium" fontWeight="600" color="textPrimary">
                  New Inbound Voucher
                </Text>
                <CurvedChevronRight size={15} color={colors.textPrimary} />
              </Pressable>
            </View>
          ) : null}

          {/* Block 3b: Quiet Utility Accordion for Printing Blank Labels */}
          {mode === 'labels' ? (
            <View style={styles.groupedSurface}>
              <Pressable
                style={({ pressed }) => [styles.utilityRow, pressed && styles.rowPressed]}
                onPress={() => {
                  triggerHaptic('tap');
                  if (Platform.OS !== 'web') {
                    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                  }
                  setShowBlankPrint(value => !value);
                }}
                accessibilityRole="button"
                accessibilityState={{ expanded: showBlankPrint }}
                accessibilityLabel="Print blank labels"
              >
                <Printer size={18} color={colors.textSecondary} strokeWidth={1.9} />
                <View style={styles.productMeta}>
                  <Text variant="bodyMedium" fontWeight="600">
                    Print blank labels
                  </Text>
                  <Text variant="caption" color="textSecondary">
                    Issue blank QR stickers
                  </Text>
                </View>
                {showBlankPrint ? (
                  <CurvedChevronUp size={15} color={colors.textPrimary} />
                ) : (
                  <CurvedChevronDown size={15} color={colors.textPrimary} />
                )}
              </Pressable>

              {showBlankPrint ? (
                <View style={styles.utilityExpanded}>
                  <View style={styles.inputRow}>
                    <TextInput
                      style={[styles.blankCountInput, styles.tabularNums]}
                      value={blankCount}
                      onChangeText={(text) => {
                        const digits = text.replace(/[^0-9]/g, '').slice(0, 3);
                        if (!digits) {
                          setBlankCount('');
                          return;
                        }
                        setBlankCount(String(Math.min(200, Number.parseInt(digits, 10))));
                      }}
                      keyboardType="number-pad"
                      selectTextOnFocus
                      accessibilityLabel={t('Number of labels')}
                    />
                    <Pressable
                      disabled={printing}
                      onPress={() => {
                        triggerHaptic('tap');
                        void printBlank();
                      }}
                      style={({ pressed }) => [
                        styles.printBlankBtn,
                        printing && styles.disabled,
                        pressed && styles.rowPressed,
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel="Print Labels"
                    >
                      <Printer size={16} color={colors.textPrimary} strokeWidth={2} />
                      <Text variant="bodyMedium" fontWeight="600" color="textPrimary" style={styles.tabularNums}>
                        {printing ? t('Loading…') : t('Print {count} Labels', { count: blankNumber })}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {error ? (
            <View style={styles.error}>
              <Text variant="body" color="dangerText" accessibilityRole="alert">
                {error}
              </Text>
            </View>
          ) : null}
        </ScrollView>

        {/* Symmetrical Sticky Primary Footer for BOTH Modes */}
        <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 14) }]}>
          {footerHint && !pending ? (
            <Text variant="caption" color="textMuted" textAlign="center" style={styles.footerHint}>
              {footerHint}
            </Text>
          ) : null}
          {mode === 'new' ? (
            <Button
              title={number > 1 ? t('Create {count} Containers', { count: number }) : 'Create Container'}
              fullWidth
              loading={pending}
              disabled={!canCreateNew}
              onPress={() => {
                void create();
              }}
            />
          ) : (
            <Button
              title="Scan Container Labels"
              icon={ScanLine}
              fullWidth
              disabled={!labelScanReady}
              onPress={() => {
                triggerHaptic('tap');
                setLabelScanner(true);
              }}
            />
          )}
        </View>
      </KeyboardAvoidingView>

      {picker ? (
        <ReceivingProductPicker
          selectedProduct={product}
          initialBarcode={picker.barcode}
          onClose={() => setPicker(null)}
          onSelect={(chosen) => {
            setProduct(chosen);
            setPicker(null);
          }}
        />
      ) : null}
      <Scanner
        visible={labelScanner}
        continuous
        expect={['CONTAINER']}
        title="Scan container labels"
        manualLabel="Label code"
        placeholder="Scan or type the label code"
        onClose={() => setLabelScanner(false)}
        onScanResult={(_raw, scanned) => claimLabel(scanned.code)}
      />
      <BarcodeScannerHUD
        visible={scan !== null}
        onClose={() => setScan(null)}
        onDismiss={flushPendingPicker}
        onScanResult={onScanned}
        title={scan === 'product' ? 'Scan product barcode' : 'Scan package barcode'}
        manualLabel={scan === 'product' ? 'Product barcode' : 'Package barcode'}
        placeholder={scan === 'product' ? 'Enter or scan the product barcode' : 'Enter or scan the package barcode'}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
    },
    flexOne: {
      flex: 1,
    },
    content: {
      padding: 16,
      gap: 16,
    },
    pressed: {
      opacity: 0.78,
    },
    rowPressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    disabled: {
      opacity: 0.45,
    },
    tabularNums: {
      fontVariant: ['tabular-nums'],
    },
    sectionBlock: {
      gap: 8,
    },
    sectionEyebrow: {
      paddingLeft: 4,
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    productSurface: {
      flexDirection: 'row',
      alignItems: 'center',
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    productMain: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 64,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    productIcon: {
      width: 36,
      height: 36,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      flexShrink: 0,
    },
    productIconSelected: {
      backgroundColor: colors.primaryLight,
      borderColor: colors.primaryBorder,
    },
    productMeta: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    productVertDivider: {
      width: StyleSheet.hairlineWidth,
      height: 32,
      backgroundColor: colors.border,
    },
    productScanBtn: {
      width: 54,
      minHeight: 64,
      alignItems: 'center',
      justifyContent: 'center',
    },
    groupedSurface: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    insetDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 16,
    },
    inlineRowWrap: {
      paddingBottom: 0,
    },
    inlineRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      minHeight: 56,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    inlineLabel: {
      flex: 1,
      minWidth: 0,
    },
    inlineValidation: {
      paddingHorizontal: 16,
      paddingBottom: 10,
    },
    inlineValueInput: {
      minWidth: 112,
      height: 36,
      paddingHorizontal: 0,
      paddingVertical: 0,
      color: colors.textPrimary,
      textAlign: 'right',
    },
    inlineValueEmpty: {
      fontSize: 15,
      fontWeight: '400',
    },
    inlineValueFilled: {
      fontSize: 16,
      fontWeight: '700',
    },
    inlineValueError: {
      color: colors.dangerText,
    },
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
      width: 46,
      height: 30,
      padding: 0,
      textAlign: 'center',
      fontSize: 15,
      fontWeight: '700',
      color: colors.textPrimary,
    },
    optionalHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      minHeight: 52,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    optionalRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      maxWidth: '50%',
    },
    optionalPreview: {
      flexShrink: 1,
    },
    optionalBody: {
      paddingHorizontal: 16,
      paddingBottom: 14,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    rowInput: {
      flex: 1,
      height: 44,
      paddingHorizontal: 12,
      borderRadius: radii.control,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      color: colors.textPrimary,
      fontSize: 15,
    },
    scanSmall: {
      width: 44,
      height: 44,
      borderRadius: radii.control,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
    },
    utilityRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 56,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    utilityExpanded: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    blankCountInput: {
      width: 72,
      height: 44,
      paddingHorizontal: 10,
      borderRadius: radii.control,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      color: colors.textPrimary,
      fontSize: 15,
      fontWeight: '600',
      textAlign: 'center',
    },
    printBlankBtn: {
      flex: 1,
      height: 44,
      borderRadius: radii.control,
      borderCurve: 'continuous',
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
    },
    error: {
      padding: 12,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.dangerBg,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
    },
    footer: {
      paddingHorizontal: 16,
      paddingTop: 12,
      gap: 8,
      backgroundColor: colors.surface,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    footerHint: {
      paddingHorizontal: 4,
    },
    receiptCard: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    receiptAccentBar: {
      height: 3,
      width: '100%',
    },
    receiptEyebrow: {
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.85,
      textTransform: 'uppercase',
    },
    doneCountDisplay: {
      fontSize: 22,
      lineHeight: 27,
      letterSpacing: -0.4,
      textAlign: 'center',
    },
    doneHero: {
      alignItems: 'center',
      gap: 6,
      paddingTop: 22,
      paddingBottom: 14,
      paddingHorizontal: 16,
    },
    kpiStrip: {
      marginTop: 12,
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      paddingVertical: 10,
    },
    kpiCell: {
      flex: 1,
      alignItems: 'center',
      gap: 3,
      paddingHorizontal: 6,
    },
    kpiDivider: {
      width: StyleSheet.hairlineWidth,
      height: 26,
      backgroundColor: colors.rowSeparator,
    },
    kpiLabel: {
      fontSize: 10.5,
      lineHeight: 14,
      fontWeight: '700',
      letterSpacing: 0.6,
      textTransform: 'uppercase',
    },
    receiptManifestHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingTop: 6,
      paddingBottom: 8,
    },
    manifestCount: {
      fontSize: 11.5,
      fontWeight: '700',
    },
    indexCol: {
      width: 24,
      fontSize: 12,
      fontWeight: '600',
    },
    doneActions: {
      gap: 10,
    },
    secondaryActionBtn: {
      width: '100%',
      minHeight: 46,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      ...shadows.sm,
    },
    codeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 54,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    claimedRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 48,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    codeText: {
      flex: 1,
      fontSize: 15,
    },
    printIconBtn: {
      width: 44,
      height: 44,
      borderRadius: radii.control,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceSubtle,
    },
  });
