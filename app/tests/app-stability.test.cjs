const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createLoader = require('./load-module.cjs');
const plain = x => JSON.parse(JSON.stringify(x));
const rn = { Platform: { OS: 'android' }, LayoutAnimation: { Presets: { easeInEaseOut: { create: {}, update: {}, delete: {} } }, Types: { easeInEaseOut: 'easeInEaseOut' }, configureNext() {} } };

test('an uncaught error keeps a started app open, and still reaches the original handler before the first screen', () => {
  const quiet = { ...console, warn() {} };
  const { installCrashGuard, markAppMounted } = createLoader({}, { console: quiet })('src/app/crashGuard.ts');
  let handler; const original = []; const told = [];
  const utils = { getGlobalHandler: () => e => original.push(e), setGlobalHandler: h => { handler = h; } };
  installCrashGuard(utils, { dev: true });
  assert.equal(handler, undefined, 'development keeps the red box');
  installCrashGuard(utils, { dev: false, onError: e => { told.push(e); throw new Error('toast failed'); } });
  handler('early', true);
  assert.deepEqual(original, ['early']);
  markAppMounted();
  handler('tap', true);
  assert.deepEqual(original, ['early']);
  assert.deepEqual(told, ['tap']);
});

test('Back on Home leaves the app only on a second press within two seconds', () => {
  const { createExitGuard } = createLoader({ 'react-native': rn, 'expo-secure-store': {} })('src/app/navigation/NavigationContext.tsx');
  let now = 0;
  const press = createExitGuard(() => now);
  assert.equal(press(), false);
  now = 5_000; assert.equal(press(), false);
  now = 6_000; assert.equal(press(), true);
  now = 6_500; assert.equal(press(), false, 'a left app starts over');
});

test('the camera keeps the open screen only while it is open', async () => {
  const store = new Map();
  const secure = { setItemAsync: async (k, v) => { store.set(k, v); }, getItemAsync: async k => store.get(k) ?? null, deleteItemAsync: async k => { store.delete(k); } };
  const { withReturnPoint, registerReturnStack, takeReturnPoint, parseReturnPoint } =
    createLoader({ 'react-native': rn, 'expo-secure-store': secure })('src/shared/utils/returnPoint.ts');
  const stack = [{ screen: 'home', params: {} }, { screen: 'inspection_case', params: { caseId: 'c1' } }];
  registerReturnStack(() => stack);
  await withReturnPoint(async () => { assert.equal(store.size, 1); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.size, 0);
  assert.equal(await takeReturnPoint(), null);
  void withReturnPoint(() => new Promise(() => {})); // Android ends the process here
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(await takeReturnPoint()), stack);
  assert.equal(await takeReturnPoint(), null, 'used once');
  assert.equal(parseReturnPoint(JSON.stringify({ at: 0, stack }), 11 * 60_000), null);
  assert.equal(parseReturnPoint('broken', 0), null);
});

test('Android never animates removed views', () => {
  const { layoutTransitionFor } = createLoader({ 'react-native': rn })('src/shared/motion/layoutTransition.ts');
  assert.deepEqual(Object.keys(layoutTransitionFor('android')).sort(), ['duration', 'update']);
  assert.ok(layoutTransitionFor('ios').delete);
});

test('live telemetry is limited in rate, keeps the last value, and merges only newer poses', async () => {
  const { createTelemetryStore, throttleLatest } = createLoader({})('src/shared/realtime/telemetryStore.ts');
  const store = createTelemetryStore();
  let pushes = 0; let seen;
  const throttle = throttleLatest(() => { pushes++; seen = store.get().A; }, 40);
  store.subscribe(throttle.request);
  for (let i = 1; i <= 20; i++) store.patch({ A: i });
  assert.equal(pushes, 1);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(pushes, 2); assert.equal(seen, 20);

  const { mergeLivePoses } = createLoader({})('src/shared/maps/hooks/useLiveRobots.ts');
  const robots = [{ id: 'r1', code: 'RBT-001', poseX: 1, poseY: 1, poseYaw: 0, batteryPercent: 80, lastTelemetryAt: '2026-12-20T10:00:01Z' }];
  const event = { robotId: 'r1', robotCode: 'RBT-001', poseX: 2, poseY: 3, poseYaw: 1, batteryPercent: null, lastTelemetryAt: '2026-12-20T10:00:02Z' };
  const merged = mergeLivePoses(robots, { 'RBT-001': event });
  assert.equal(merged[0].poseX, 2); assert.equal(merged[0].batteryPercent, 80);
  assert.equal(mergeLivePoses(robots, { 'RBT-001': { ...event, lastTelemetryAt: '2026-12-20T10:00:00Z' } }), robots);
  assert.equal(mergeLivePoses(robots, { 'RBT-001': { ...event, poseX: null } }), robots);
  assert.equal(mergeLivePoses(robots, {}), robots);
});

test('fleet telemetry freshness compares epoch time across fractional-second and timezone formats', () => {
  const { isStaleTelemetry } = createLoader({
    'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
    '@tanstack/react-query': { useQuery() {}, useQueryClient() {} },
    'src/shared/api/fleetApi.ts': { listRobots: async () => ({ items: [] }) },
    'src/shared/realtime/realtimeClient.ts': { realtimeClient: { isConnected: false } },
  })('src/shared/maps/hooks/useMapFleet.ts');

  assert.equal(isStaleTelemetry('2026-12-20T10:00:01.500Z', '2026-12-20T10:00:01Z'), false);
  assert.equal(isStaleTelemetry('2026-12-20T10:00:01.000+00:00', '2026-12-20T10:00:01Z'), false);
  assert.equal(isStaleTelemetry('2026-12-20T10:00:00.999Z', '2026-12-20T10:00:01Z'), true);
  assert.equal(isStaleTelemetry('2026-12-20T10:00:01Z', '2026-12-20T10:00:01.500Z'), true);
  assert.equal(isStaleTelemetry(null, '2026-12-20T10:00:01Z'), false);
  assert.equal(isStaleTelemetry('invalid', '2026-12-20T10:00:01Z'), false);
});

test('every static accessibilityRole in app/src is valid in React Native Android', () => {
  // React Native Android throws IllegalArgumentException on unknown values (e.g. web ARIA "menuitemradio").
  const ANDROID_ROLES = new Set([
    'none', 'button', 'dropdownlist', 'togglebutton', 'link', 'search', 'image', 'keyboardkey', 'text',
    'adjustable', 'imagebutton', 'header', 'summary', 'alert', 'checkbox', 'combobox', 'menu', 'menubar',
    'menuitem', 'progressbar', 'radio', 'radiogroup', 'scrollbar', 'spinbutton', 'switch', 'tab', 'tabbar',
    'tablist', 'timer', 'list', 'toolbar', 'grid', 'pager', 'scrollview', 'horizontalscrollview',
    'viewgroup', 'webview', 'drawerlayout', 'slidingdrawer', 'iconmenu',
  ]);
  const srcRoot = path.resolve(__dirname, '..', 'src');
  const invalid = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        for (const match of text.matchAll(/accessibilityRole\s*=\s*["']([^"']+)["']/g)) {
          if (!ANDROID_ROLES.has(match[1])) {
            invalid.push(`${path.relative(srcRoot, full)}: ${match[1]}`);
          }
        }
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(invalid, []);
});
