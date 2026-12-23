const { test } = require('node:test');
const assert = require('node:assert/strict');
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

// Android throws IllegalArgumentException (native, force stop) for a role it does not know, e.g. 'menuitemradio'.
// Same list as ReactAccessibilityDelegate.AccessibilityRole in react-native 0.88 (lowercase, '_' removed).
test('every accessibilityRole in the app is one Android knows', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const known = new Set(['none', 'button', 'dropdownlist', 'togglebutton', 'link', 'search', 'image', 'imagebutton',
    'keyboardkey', 'text', 'adjustable', 'summary', 'header', 'alert', 'checkbox', 'combobox', 'menu', 'menubar',
    'menuitem', 'progressbar', 'radio', 'radiogroup', 'scrollbar', 'spinbutton', 'switch', 'tab', 'tablist', 'timer',
    'list', 'grid', 'pager', 'scrollview', 'horizontalscrollview', 'viewgroup', 'webview', 'drawerlayout',
    'slidingdrawer', 'iconmenu', 'toolbar']);
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(__dirname, '..', 'src'));
  const bad = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/accessibilityRole\s*[=:]\s*\{?\s*['"]([a-zA-Z_]+)['"]/g)) {
      if (!known.has(match[1].toLowerCase().replace(/_/g, ''))) bad.push(`${path.relative(path.join(__dirname, '..'), file)}: ${match[1]}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('telemetry freshness compares instants, not strings', () => {
  const { isStaleTelemetry } = createLoader()('src/shared/maps/mapTelemetry.ts');
  assert.equal(isStaleTelemetry('2026-12-23T10:00:01Z', '2026-12-23T10:00:01.500Z'), true);
  assert.equal(isStaleTelemetry('2026-12-23T10:00:01.500Z', '2026-12-23T10:00:01Z'), false);
  assert.equal(isStaleTelemetry('2026-12-23T10:00:02+00:00', '2026-12-23T10:00:01Z'), false);
  assert.equal(isStaleTelemetry('2026-12-23T17:00:00+07:00', '2026-12-23T10:00:01Z'), true);
  assert.equal(isStaleTelemetry(null, '2026-12-23T10:00:01Z'), false);
  assert.equal(isStaleTelemetry('invalid', '2026-12-23T10:00:01Z'), false);
});
