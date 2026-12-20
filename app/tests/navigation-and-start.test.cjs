const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-module.cjs')({ 'react-native': { Platform: { OS: 'web' } }, 'expo-secure-store': {} });
const {
  parseNavigationUrl,
  pushNavigationEntry,
  replaceNavigationEntry,
  popNavigationEntry,
  tabFor,
} = load('src/app/navigation/NavigationContext.tsx');
const { homeFleetOnMap } = load('src/features/home/homeFleet.ts');
const { jobActivityTime } = load('src/shared/realtime/jobActivity.ts');
const plain = x => JSON.parse(JSON.stringify(x));

test('deep links open the requested Jobs scope, preserving Job/request identity', () => {
  for (const [alias, scope] of [['jobs-my', 'mine'], ['jobs-global', 'global'], ['jobs-history', 'history']]) {
    assert.deepEqual(plain(parseNavigationUrl(`https://app.test/?screen=${alias}`)), { screen: 'jobs', params: { view: scope } });
  }
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=job-detail&job=job-1')), { screen: 'job_detail', params: { jobId: 'job-1' } });
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=transport-detail&requestId=request-1')), { screen: 'transport_detail', params: { requestId: 'request-1' } });
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=change-password')), { screen: 'change_password', params: {} });
  assert.equal(parseNavigationUrl('https://app.test/?screen=unknown').screen, 'home');
});
test('workflow aliases preserve the intended workflow instead of substituting Inbound', () => {
  assert.equal(parseNavigationUrl('https://app.test/?screen=point-to-point').params.workflow, 'POINT_TO_POINT_TRANSPORT');
  assert.equal(parseNavigationUrl('https://app.test/?screen=replenishment').params.workflow, 'REPLENISHMENT');
});
test('voucher links preserve document/warehouse identity and remain separate from transport creation', () => {
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=stock-vouchers&warehouseId=wh')), { screen: 'stock_vouchers', params: { warehouseId: 'wh' } });
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=stock-voucher&voucherId=pn-1&warehouseId=wh')), { screen: 'stock_voucher_detail', params: { warehouseId: 'wh', voucherId: 'pn-1' } });
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=container-detail&barcode=C181126001')), { screen: 'container_detail', params: { barcode: 'C181126001' } });
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=container_detail&containerId=c-1')), { screen: 'container_detail', params: { containerId: 'c-1' } });
  assert.deepEqual(plain(parseNavigationUrl('https://app.test/?screen=stock-voucher-new&warehouseId=wh&voucherType=OUTBOUND')), { screen: 'stock_voucher_create', params: { warehouseId: 'wh', voucherType: 'OUTBOUND' } });
  assert.equal(parseNavigationUrl('https://app.test/?screen=create-container').screen, 'create_container');
});
test('Home roster is scoped to the current warehouse and map, retaining actual offline/disabled states', () => {
  const context = { warehouse: { id: 'wh' }, map: { id: 'map-new', warehouseId: 'wh' } };
  const base = { warehouseId: 'wh', currentMapVersionId: 'map-new', isEnabled: true, isOnline: true, status: 'AVAILABLE', batteryPercent: 75, linearVelocity: 0 };
  const fleet = [
    { ...base, code: 'LOCAL' },
    { ...base, code: 'OLD-MAP', currentMapVersionId: 'map-old' },
    { ...base, code: 'OTHER-WH', warehouseId: 'other' },
    { ...base, code: 'OFFLINE', isOnline: false, status: 'EXECUTING' },
    { ...base, code: 'DISABLED', isEnabled: false },
    { ...base, code: 'NOT-READY', status: 'OFFLINE' },
  ];
  const rows = homeFleetOnMap(fleet, context);
  assert.deepEqual(plain(rows.map(row => row.id)), ['LOCAL', 'OFFLINE', 'DISABLED', 'NOT-READY']);
  assert.equal(rows.filter(row => row.active).length, 2);
  assert.equal(rows.find(row => row.id === 'OFFLINE').statusLabel, 'Offline');
  assert.equal(rows.find(row => row.id === 'OFFLINE').lastReported, true);
  assert.equal(rows.find(row => row.id === 'DISABLED').statusLabel, 'Disabled · Online');
  assert.equal(rows.find(row => row.id === 'NOT-READY').statusLabel, 'Online · Not Ready');
  assert.equal(homeFleetOnMap(fleet, null).length, 0);
  assert.equal(homeFleetOnMap(fleet, { ...context, map: { ...context.map, warehouseId: 'different' } }).length, 0);
});
test('Home roster preserves last reported data but cannot claim current availability when refresh is unavailable or paused', () => {
  const context = { warehouse: { id: 'wh' }, map: { id: 'map-new', warehouseId: 'wh' } };
  const robot = { warehouseId: 'wh', currentMapVersionId: 'map-new', code: 'LOCAL', isEnabled: true, isOnline: true,
    status: 'AVAILABLE', batteryPercent: 70, linearVelocity: 0.25 };
  for (const mode of ['unavailable', 'paused']) {
    const row = homeFleetOnMap([robot], context, mode)[0];
    assert.equal(row.active, false);
    assert.equal(row.lastReported, true);
    assert.equal(row.statusLabel, 'Last Reported · Available');
    assert.equal(row.tone, 'neutral');
    assert.equal(row.speed, '0.25 m/s');
    assert.equal(row.battery, 70);
  }
  assert.equal(homeFleetOnMap([robot], context, 'polling')[0].active, true);
  assert.equal(homeFleetOnMap([robot], context, 'live')[0].lastReported, false);
  assert.equal(robot.isOnline, true);
});
test('Start delegates robot selection to BE and preserves the returned assignment', async () => {
  let command;
  class ApiError extends Error {}
  const apiLoad = require('./load-module.cjs')({ 'src/shared/api/client.ts': { ApiError, apiFetch: async (url, init) => {
    if (init?.method === 'POST') {
      command = { url, body: JSON.parse(init.body) };
      return { id: 'job', jobNo: 'JOB', mapVersionId: 'map-new', workflowId: 'workflow', status: 'RUNNING',
        assignedRobotId: 'server-chosen', tasks: [], containers: [], contextValues: {} };
    }
    if (url === '/api/fleet/robots') return { items: [{ id: 'server-chosen', code: 'RBT-SYSTEM' }], total: 1 };
    if (url.includes('/navigation/maps/')) return { id: 'map-new', warehouseId: 'wh', endpoints: [] };
    if (url.includes('/workflows/')) return { id: 'workflow', code: 'INBOUND_PUTAWAY', name: 'Inbound' };
    throw new Error('Unexpected read');
  } } });
  const updated = await apiLoad('src/shared/api/executionApi.ts').startJob('job');
  assert.deepEqual(command, { url: '/api/workflow-execution/jobs/job/start', body: { robotId: null } });
  assert.equal(updated.assignedRobotId, 'server-chosen');
  assert.equal(updated.contextValues.assignedRobotCode, 'RBT-SYSTEM');
  const mapped = apiLoad('src/features/jobs/jobData.ts').mapJobDetailToAppJobItem(updated);
  assert.equal(mapped.mapVersionId, 'map-new');
  assert.equal(mapped.robot, 'RBT-SYSTEM');
});
test('rehydrated Job activity reports actual dates and never invents Just now', () => {
  assert.match(jobActivityTime({ createdAt: '2026-10-16T04:28:00Z' }), /^Created /);
  assert.match(jobActivityTime({ startedAt: '2026-10-28T04:28:00Z' }), /^Started /);
  assert.match(jobActivityTime({ completedAt: '2026-10-28T05:28:00Z' }), /^Finished /);
  assert.equal(jobActivityTime({ createdAt: 'invalid' }), 'Time Unavailable');
});

test('navigation stack unwinds completed flows and resets cleanly to main tabs', () => {
  assert.equal(tabFor('payload_recovery'), 'jobs');
  assert.equal(tabFor('fleet_recall'), 'home');

  // Navigating to a main tab resets stack instead of piling on top of sub-screens.
  const tabReset = pushNavigationEntry(
    [{ screen: 'home', params: {} }, { screen: 'job_detail', params: { jobId: 'j1' } }],
    'jobs',
  );
  assert.deepEqual(plain(tabReset), {
    stack: [{ screen: 'jobs', params: {} }],
    historyMode: 'replace',
  });

  // Returning to JobDetail from PayloadRecovery via replace unwinds PayloadRecovery so Back exits straight to Jobs.
  const recoveryStack = [
    { screen: 'jobs', params: {} },
    { screen: 'job_detail', params: { jobId: 'j1' } },
    { screen: 'payload_recovery', params: { jobId: 'j1' } },
  ];
  const afterRecovery = replaceNavigationEntry(recoveryStack, 'job_detail', { jobId: 'j1' });
  assert.deepEqual(plain(afterRecovery), [
    { screen: 'jobs', params: {} },
    { screen: 'job_detail', params: { jobId: 'j1' } },
  ]);
  assert.deepEqual(plain(popNavigationEntry(afterRecovery)), [{ screen: 'jobs', params: {} }]);

  // Pushing a job already present in the stack also unwinds intermediate steps.
  const pushedExisting = pushNavigationEntry(recoveryStack, 'job_detail', { jobId: 'j1' });
  assert.deepEqual(plain(pushedExisting), {
    stack: [
      { screen: 'jobs', params: {} },
      { screen: 'job_detail', params: { jobId: 'j1' } },
    ],
    historyMode: 'replace',
  });

  // Completing transport_create and opening the job replaces the composer so Back goes to Transport.
  const afterTransport = replaceNavigationEntry(
    [{ screen: 'transport', params: {} }, { screen: 'transport_create', params: {} }],
    'job_detail',
    { jobId: 'j2' },
  );
  assert.deepEqual(plain(afterTransport), [
    { screen: 'transport', params: {} },
    { screen: 'job_detail', params: { jobId: 'j2' } },
  ]);
  assert.deepEqual(plain(popNavigationEntry(afterTransport)), [{ screen: 'transport', params: {} }]);

  // Chained creation flows (create_container -> stock_voucher_create -> stock_voucher_detail) drop completed steps.
  const s1 = replaceNavigationEntry(
    [{ screen: 'transport', params: {} }, { screen: 'create_container', params: {} }],
    'stock_voucher_create',
    {},
  );
  const s2 = replaceNavigationEntry(s1, 'stock_voucher_detail', { voucherId: 'v1' });
  assert.deepEqual(plain(s2), [
    { screen: 'transport', params: {} },
    { screen: 'stock_voucher_detail', params: { voucherId: 'v1' } },
  ]);
  assert.deepEqual(plain(popNavigationEntry(s2)), [{ screen: 'transport', params: {} }]);

  // Consuming one-shot modal params on job_detail keeps the stack intact and prevents modal reopen after Back from live_map.
  const modalStack = [
    { screen: 'jobs', params: {} },
    { screen: 'job_detail', params: { jobId: 'j1', modal: 'issue', category: 'DAMAGED', containerId: 'c1' } },
  ];
  const cleanedJobStack = replaceNavigationEntry(modalStack, 'job_detail', { jobId: 'j1' });
  const withMap = pushNavigationEntry(cleanedJobStack, 'live_map', { jobId: 'j1' }).stack;
  assert.deepEqual(plain(popNavigationEntry(withMap)), [
    { screen: 'jobs', params: {} },
    { screen: 'job_detail', params: { jobId: 'j1' } },
  ]);

  // Popping a single deep-linked sub-screen falls back to its owning tab.
  assert.deepEqual(
    plain(popNavigationEntry([{ screen: 'payload_recovery', params: { jobId: 'j1' } }])),
    [{ screen: 'jobs', params: {} }],
  );
  assert.deepEqual(
    plain(popNavigationEntry([{ screen: 'change_password', params: {} }])),
    [{ screen: 'home', params: {} }],
  );
  assert.deepEqual(
    plain(popNavigationEntry([{ screen: 'block_path', params: {} }])),
    [{ screen: 'home', params: {} }],
  );
});
