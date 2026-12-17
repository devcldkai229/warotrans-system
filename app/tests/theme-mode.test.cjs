const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');

test('lightColors and darkColors have exact key parity and valid syncActiveColors mutation', () => {
  const load = createLoader();
  const { lightColors, darkColors, colors, syncActiveColors, LIGHT_HEX_TO_TOKEN } = load('src/shared/theme/colors.ts');
  const { lightShadows, darkShadows, shadows, syncActiveShadows } = load('src/shared/theme/shadows.ts');
  const { zoneColor } = load('src/shared/maps/mapPresentation.ts');

  assert.deepEqual(Object.keys(lightColors).sort(), Object.keys(darkColors).sort());
  assert.deepEqual(Object.keys(lightShadows).sort(), Object.keys(darkShadows).sort());

  // Default is light
  assert.equal(colors.background, lightColors.background);
  assert.equal(colors.surface, '#ffffff');
  // Zone colours are the web console's fixed palette (mapStyle.ts), the same in both themes.
  assert.equal(zoneColor('JUNCTION'), '#5c6bc0');

  // Switch to dark
  syncActiveColors('dark');
  syncActiveShadows('dark');
  assert.equal(colors.background, darkColors.background);
  assert.equal(colors.surface, darkColors.surface);
  assert.equal(colors.textPrimary, darkColors.textPrimary);
  assert.equal(shadows.sm.shadowOpacity, darkShadows.sm.shadowOpacity);
  assert.equal(zoneColor('JUNCTION'), '#5c6bc0');

  // Switch back to light
  syncActiveColors('light');
  syncActiveShadows('light');
  assert.equal(colors.background, lightColors.background);
  assert.equal(colors.surface, '#ffffff');
  // Zone colours are the web console's fixed palette (mapStyle.ts), the same in both themes.
  assert.equal(zoneColor('JUNCTION'), '#5c6bc0');

  // Verify LIGHT_HEX_TO_TOKEN maps to existing ThemeColors keys
  for (const token of Object.values(LIGHT_HEX_TO_TOKEN)) {
    assert.ok(token in lightColors, `Missing token ${token} in lightColors`);
    assert.ok(token in darkColors, `Missing token ${token} in darkColors`);
  }
});

test('resolveThemeScheme resolves system, light, and dark modes accurately', () => {
  const load = createLoader({
    react: {
      createContext: () => ({}),
      useContext: () => ({}),
      useState: (v) => [v, () => {}],
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
    },
    'react-native': {
      useColorScheme: () => 'light',
      Platform: { OS: 'ios' },
    },
    '../api/secureStore': {
      getStoredThemeMode: async () => null,
      saveStoredThemeMode: async () => {},
    },
  });
  const { resolveThemeScheme } = load('src/shared/theme/ThemeContext.tsx');

  assert.equal(resolveThemeScheme('light', 'dark'), 'light');
  assert.equal(resolveThemeScheme('dark', 'light'), 'dark');
  assert.equal(resolveThemeScheme('system', 'dark'), 'dark');
  assert.equal(resolveThemeScheme('system', 'light'), 'light');
  assert.equal(resolveThemeScheme('system', null), 'light');
  assert.equal(resolveThemeScheme('system', undefined), 'light');
});

test('saveStoredThemeMode and getStoredThemeMode persist and validate theme preferences', async () => {
  const memoryStore = new Map();
  const load = createLoader({
    'react-native': { Platform: { OS: 'ios' } },
    'expo-secure-store': {
      getItemAsync: async (key) => memoryStore.get(key) ?? null,
      setItemAsync: async (key, val) => { memoryStore.set(key, val); },
      deleteItemAsync: async (key) => { memoryStore.delete(key); },
    },
  });
  const { getStoredThemeMode, saveStoredThemeMode, THEME_MODE_KEY } = load('src/shared/api/secureStore.ts');

  assert.equal(await getStoredThemeMode(), null);

  await saveStoredThemeMode('dark');
  assert.equal(await getStoredThemeMode(), 'dark');

  await saveStoredThemeMode('light');
  assert.equal(await getStoredThemeMode(), 'light');

  await saveStoredThemeMode('system');
  assert.equal(await getStoredThemeMode(), 'system');

  memoryStore.set(THEME_MODE_KEY, 'invalid-mode');
  assert.equal(await getStoredThemeMode(), null);
});

test('typography maps every weight to bundled static TTF faces with fontWeight 400 on Android and preserves CSS weights on Web', () => {
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const loadAndroid = createLoader({
    'react-native': {
      Platform: {
        OS: 'android',
        select: (map) => map.android ?? map.default,
      },
    },
  });
  const { typography: androidType, resolveFontFace: androidResolve, resolveNativeTextStyle } = loadAndroid('src/shared/theme/typography.ts');

  assert.equal(androidType.fontSans, 'Inter-Regular');
  assert.equal(androidType.fontMono, 'JetBrainsMono-Medium');
  assert.deepEqual(plain(androidResolve('sans', '400')), { fontFamily: 'Inter-Regular', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('sans', '500')), { fontFamily: 'Inter-Medium', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('sans', '600')), { fontFamily: 'Inter-SemiBold', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('sans', '700')), { fontFamily: 'Inter-Bold', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('sans', '800')), { fontFamily: 'Inter-Bold', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('sans', 'bold')), { fontFamily: 'Inter-Bold', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('mono', '400')), { fontFamily: 'JetBrainsMono-Medium', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('mono', '500')), { fontFamily: 'JetBrainsMono-Medium', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('mono', '600')), { fontFamily: 'JetBrainsMono-SemiBold', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('mono', '700')), { fontFamily: 'JetBrainsMono-Bold', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('display', '600')), { fontFamily: 'SpaceGrotesk-SemiBold', fontWeight: '400' });
  assert.deepEqual(plain(androidResolve('display', '700')), { fontFamily: 'SpaceGrotesk-Bold', fontWeight: '400' });
  assert.deepEqual(
    plain(resolveNativeTextStyle({ fontFamily: androidType.fontMono, fontWeight: '600' })),
    { fontFamily: 'JetBrainsMono-SemiBold', fontWeight: '400' },
  );
  assert.deepEqual(
    plain(resolveNativeTextStyle({ fontFamily: androidType.fontSans, fontWeight: '700' })),
    { fontFamily: 'Inter-Bold', fontWeight: '400' },
  );

  const loadWeb = createLoader({
    'react-native': {
      Platform: {
        OS: 'web',
        select: (map) => map.web ?? map.default,
      },
    },
  });
  const { typography: webType, resolveFontFace: webResolve, resolveNativeTextStyle: webNativeResolve } = loadWeb('src/shared/theme/typography.ts');

  assert.ok(webType.fontSans.includes('Inter'));
  assert.ok(webType.fontMono.includes('JetBrains Mono'));
  assert.deepEqual(plain(webResolve('sans', '600')), { fontFamily: webType.fontSans, fontWeight: '600' });
  assert.deepEqual(plain(webResolve('mono', '700')), { fontFamily: webType.fontMono, fontWeight: '700' });
  assert.deepEqual(plain(webResolve('display', '700')), { fontFamily: webType.fontDisplayBold, fontWeight: '400' });
  assert.equal(webNativeResolve({ fontFamily: webType.fontSans, fontWeight: '700' }), null);
});
