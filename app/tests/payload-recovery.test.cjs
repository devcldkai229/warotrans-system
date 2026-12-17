const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');

const plain = (value) => JSON.parse(JSON.stringify(value));

const {
  allowedManualDisposition,
  candidateReasonLabel,
  eligibleRecoveryEndpoints,
  recoveryActionReasonLabel,
  rankedRecoveryEndpoints,
  recoveryPhaseLabel,
  recoveryReasonLabel,
  waitsForTechnician,
  recoveryPhaseFromCase,
  recoveryScanProgress,
  recordRecoveryScan,
} = createLoader()('src/features/safety/payloadRecoveryData.ts');

function loadExecutionApi(apiFetch, token = 'staff-token') {
  return createLoader({
    'src/shared/api/client.ts': {
      apiFetch,
      ApiError: class ApiError extends Error {
        constructor(status, code, message) {
          super(message);
          this.status = status;
          this.code = code;
        }
      },
      getAccessToken: () => token,
    },
    'src/shared/api/navigationApi.ts': { getMapVersionDetail: async () => ({ id: 'map-1', endpoints: [] }) },
    'src/shared/api/workflowApi.ts': { getWorkflow: async () => ({ id: 'wf-1' }) },
    'src/shared/api/fleetApi.ts': { listRobots: async () => ({ items: [] }) },
  })('src/shared/api/executionApi.ts');
}

const makeRecovery = (overrides = {}) => ({
  id: 'case-1',
  jobId: 'job-1',
  status: 'OPEN',
  reason: 'Motor fault',
  fromRobotId: 'rbt-1',
  toRobotId: null,
  recoveryEndpointId: null,
  containerIds: ['ctn-1', 'ctn-2'],
  robotArrived: false,
  confirmedBy: null,
  confirmedAt: null,
  note: null,
  createdAt: '2026-11-20T09:00:00Z',
  resolvedAt: null,
  claimedBy: null,
  version: 1,
  containers: [
    { containerId: 'ctn-1', barcode: 'CTN-0001' },
    { containerId: 'ctn-2', barcode: 'CTN-0002' },
  ],
  availableActions: [
    { action: 'CLAIM', allowed: true, reason: null },
    { action: 'RELEASE', allowed: false, reason: 'recovery_claim_required' },
    { action: 'ASSIGN', allowed: false, reason: 'recovery_claim_required' },
    { action: 'UNASSIGN', allowed: false, reason: 'recovery_claim_required' },
    { action: 'CONFIRM', allowed: false, reason: 'recovery_claim_required' },
    { action: 'RESUME_SAME_ROBOT', allowed: false, reason: 'recovery_claim_required' },
  ],
  ...overrides,
});

const rawJob = (overrides = {}) => ({
  id: 'job-1',
  jobNo: 'JOB-101',
  workflowId: 'wf-1',
  mapVersionId: 'map-1',
  provisioningKey: 'pk-1',
  status: 'PAUSED',
  containers: [],
  tasks: [],
  ...overrides,
});

test('getJobRecovery reads the server contract and rejects invalid payloads; staff never pick the rescue robot', async () => {
  const api = loadExecutionApi(async (url) => {
    if (url.endsWith('/recovery')) return { recovery: makeRecovery() };
    throw new Error(`unexpected ${url}`);
  });

  const rec = await api.getJobRecovery('job-1');
  assert.equal(rec.id, 'case-1');
  assert.equal(api.isRecoveryActionAllowed(rec, 'CLAIM'), true);
  assert.equal(api.isRecoveryActionAllowed(rec, 'ASSIGN'), false);
  assert.equal(api.getRecoveryAction(rec, 'ASSIGN').reason, 'recovery_claim_required');

  const nullApi = loadExecutionApi(async () => ({ recovery: null }));
  assert.equal(await nullApi.getJobRecovery('job-1'), null);

  // 2026-12-03: the system chooses the rescue robot; the app has no way to name or call one back.
  assert.equal(api.listRecoveryCandidates, undefined);
  assert.equal(api.assignRecoveryRobot, undefined);
  assert.equal(api.unassignRecoveryRobot, undefined);

  await assert.rejects(
    () => loadExecutionApi(async () => ({ recovery: makeRecovery({ jobId: 'other' }) })).getJobRecovery('job-1'),
    error => error.status === 502 && error.code === 'recovery_invalid',
  );
});

test('recovery mutations send caseId/version, bind caller token, and validate scans/note', async () => {
  const calls = [];
  const api = loadExecutionApi(async (url, init = {}, token) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null, token });
    if (url.endsWith('/claim') || url.endsWith('/release') || url.endsWith('/discrepancy') || url.endsWith('/operator-handover/confirm')
      || url.endsWith('/manual-delivery')) {
      return { recovery: makeRecovery({ claimedBy: 'staff-a', version: 2 }) };
    }
    if (url.endsWith('/transfer-confirm')) {
      return rawJob({ status: 'PAUSED' });
    }
    throw new Error(`unexpected ${url}`);
  });

  await api.claimJobRecovery('job-1', ' case-1 ', 1);
  await api.releaseJobRecovery('job-1', 'case-1', 2);
  await api.reportRecoveryDiscrepancy('job-1', 'case-1', 2, [{ containerId: 'ctn-2', kind: 'MISSING', note: 'not on the trolley' }]);
  await api.confirmRecoveryOperatorHandover('job-1', 'case-1', 3, [{ containerId: 'ctn-1', barcode: 'CTN-0001' }]);
  const pausedAfterTransfer = await api.confirmRecoveryTransfer(
    'job-1',
    'case-1',
    4,
    ' rbt-2 ',
    [{ containerId: 'ctn-1', barcode: ' CTN-0001 ' }, { containerId: 'ctn-2', barcode: 'CTN-0002' }],
    '  Moved safely  ',
  );
  assert.equal(pausedAfterTransfer.status, 'PAUSED');

  // One flow only (lab 2026-11-29): the failed robot never goes on by itself.
  assert.equal(api.resumeRecoveryOnSameRobot, undefined);

  assert.deepEqual(calls, [
    { url: '/api/workflow-execution/jobs/job-1/recovery/claim', method: 'POST', body: { caseId: 'case-1', version: 1 }, token: 'staff-token' },
    { url: '/api/workflow-execution/jobs/job-1/recovery/release', method: 'POST', body: { caseId: 'case-1', version: 2 }, token: 'staff-token' },
    {
      url: '/api/workflow-execution/jobs/job-1/recovery/discrepancy',
      method: 'POST',
      body: { caseId: 'case-1', version: 2, items: [{ containerId: 'ctn-2', kind: 'MISSING', note: 'not on the trolley' }] },
      token: 'staff-token',
    },
    {
      url: '/api/workflow-execution/jobs/job-1/recovery/operator-handover/confirm',
      method: 'POST',
      body: { caseId: 'case-1', version: 3, scans: [{ containerId: 'ctn-1', barcode: 'CTN-0001' }], note: null },
      token: 'staff-token',
    },
    {
      url: '/api/workflow-execution/jobs/job-1/recovery/transfer-confirm',
      method: 'POST',
      body: {
        caseId: 'case-1',
        version: 4,
        robotId: 'rbt-2',
        scans: [{ containerId: 'ctn-1', barcode: 'CTN-0001' }, { containerId: 'ctn-2', barcode: 'CTN-0002' }],
        note: 'Moved safely',
      },
      token: 'staff-token',
    },
  ]);

  await assert.rejects(
    () => api.confirmRecoveryTransfer('job-1', 'case-1', 4, 'rbt-2', []),
    error => error.code === 'handover_scan_manifest_mismatch',
  );
  await assert.rejects(
    () => api.confirmRecoveryTransfer('job-1', 'case-1', 4, 'rbt-2', [{ containerId: 'ctn-1', barcode: 'CTN-0001' }], 'x'.repeat(501)),
    error => error.code === 'recovery_note_too_long',
  );
  await assert.rejects(
    () => api.confirmRecoveryManualDelivery('job-1', 'case-1', -1, [{ containerId: 'ctn-1', barcode: 'CTN-0001' }]),
    error => error.code === 'recovery_case_changed',
  );

  const armCalls = [];
  const armApi = loadExecutionApi(async (url, init = {}, token) => {
    armCalls.push({ url, method: init.method, body: JSON.parse(init.body), token });
    return {
      recovery: makeRecovery({
        version: 5,
        buttonArmed: true,
        availableActions: [{ action: 'ARM_BUTTON', allowed: true, reason: null }],
      }),
    };
  });
  const armed = await armApi.armRecoveryTransferButton(
    'job-1',
    'case-1',
    4,
    'rbt-2',
    [{ containerId: 'ctn-1', barcode: 'CTN-0001' }],
    ' Ready on robot ',
  );
  assert.equal(armed.buttonArmed, true);
  assert.equal(armApi.isRecoveryActionAllowed(armed, 'ARM_BUTTON'), true);
  assert.deepEqual(armCalls[0], {
    url: '/api/workflow-execution/jobs/job-1/recovery/arm-button',
    method: 'POST',
    body: {
      caseId: 'case-1',
      version: 4,
      robotId: 'rbt-2',
      scans: [{ containerId: 'ctn-1', barcode: 'CTN-0001' }],
      note: 'Ready on robot',
    },
    token: 'staff-token',
  });
});

test('payloadRecoveryData tracks manifest scans, phases, enabled map endpoints and error reasons', () => {
  const rec = makeRecovery({ claimedBy: 'staff-a', status: 'TARGET_ASSIGNED', robotArrived: true });
  assert.equal(recoveryPhaseFromCase(makeRecovery(), 'staff-a'), 'claim');
  assert.equal(recoveryPhaseFromCase(makeRecovery({ claimedBy: 'staff-b' }), 'staff-a'), 'claimed_other');
  assert.equal(recoveryPhaseFromCase(makeRecovery({ claimedBy: 'staff-a', status: 'OPEN' }), 'staff-a'), 'assign');
  assert.equal(recoveryPhaseFromCase(makeRecovery({ claimedBy: 'staff-a', status: 'TARGET_ASSIGNED', robotArrived: false }), 'staff-a'), 'en_route');
  assert.equal(recoveryPhaseFromCase(rec, 'staff-a'), 'confirm');
  assert.equal(recoveryPhaseFromCase(makeRecovery({ resolvedAt: '2026-11-20T10:00:00Z', status: 'TRANSFERRED' }), 'staff-a'), 'resolved');

  const badScan = recordRecoveryScan(rec, {}, 'WRONG-999');
  assert.equal(badScan.ok, false);

  const first = recordRecoveryScan(rec, {}, ' WT:C:ctn-0001 ');
  assert.equal(first.ok, true);
  assert.equal(first.containerId, 'ctn-1');
  assert.equal(first.alreadyScanned, false);

  const dup = recordRecoveryScan(rec, first.nextScanned, 'CTN-0001');
  assert.equal(dup.ok, true);
  assert.equal(dup.alreadyScanned, true);

  assert.equal(recoveryScanProgress(rec, first.nextScanned).complete, false);

  const second = recordRecoveryScan(rec, first.nextScanned, 'CTN-0002');
  const progress = recoveryScanProgress(rec, second.nextScanned);
  assert.equal(progress.complete, true);
  assert.deepEqual(plain(progress.scans), [
    { containerId: 'ctn-1', barcode: 'CTN-0001' },
    { containerId: 'ctn-2', barcode: 'CTN-0002' },
  ]);

  const endpoints = eligibleRecoveryEndpoints({
    id: 'map-1',
    endpoints: [
      { id: 'e2', mapVersionId: 'map-1', code: 'EP-B', isEnabled: true },
      { id: 'e1', mapVersionId: 'map-1', code: 'EP-A', isEnabled: true },
      { id: 'e3', mapVersionId: 'map-1', code: 'EP-OFF', isEnabled: false },
      { id: 'e4', mapVersionId: 'map-2', code: 'EP-OTHER', isEnabled: true },
    ],
  });
  assert.deepEqual(endpoints.map(e => e.code), ['EP-A', 'EP-B']);

  assert.ok(candidateReasonLabel('container_limit_exceeded').includes('bay'));
  assert.ok(recoveryActionReasonLabel('recovery_request_inactive').includes('Transport Request'));
});

test('payloadRecoveryData waits for the technician and follows the ranked transfer points', () => {
  const waiting = {
    status: 'OPEN', phase: 'ASSESSMENT_REQUIRED', sourceSecuredAt: null,
    availableActions: [{ action: 'ASSIGN', allowed: false, reason: 'recovery_source_not_secured' }],
  };
  assert.equal(waitsForTechnician(waiting), true);
  assert.equal(waitsForTechnician({ ...waiting, phase: 'SOURCE_SECURED', sourceSecuredAt: '2026-11-26T03:00:00Z' }), false);
  // A case opened before phases existed never waits.
  assert.equal(waitsForTechnician({ ...waiting, phase: null }), false);
  assert.ok(recoveryPhaseLabel('ASSESSMENT_REQUIRED').includes('technician'));
  assert.equal(recoveryPhaseLabel(null), null);
  assert.ok(recoveryActionReasonLabel('recovery_source_not_secured').includes('technician'));
  assert.ok(recoveryActionReasonLabel('robot_not_stopped').includes('hold still'));
  assert.equal(recoveryReasonLabel('recovery_requested'), 'Recovery requested');
  assert.equal(recoveryReasonLabel('robot_offline'), 'Robot offline');
  assert.equal(recoveryReasonLabel('custom_code'), 'Custom code');
  assert.equal(recoveryReasonLabel(null), null);

  const map = {
    id: 'map-1',
    endpoints: [
      { id: 'q', mapVersionId: 'map-1', code: 'EP-QUEUE', isEnabled: true },
      { id: 'p', mapVersionId: 'map-1', code: 'EP-PARKING-A', isEnabled: true },
    ],
  };
  const ranked = rankedRecoveryEndpoints([
    { endpointId: 'q', unsuitable: 'failed_robot_there' },
    { endpointId: 'p', unsuitable: null },
  ], map);
  assert.deepEqual(ranked.map(e => e.code), ['EP-PARKING-A']);
  assert.equal(rankedRecoveryEndpoints([], map), null);
});

test('payloadRecoveryData enforces phase-aware scan targets (partial unload, split-trip takeover, manual disposition)', () => {
  const splitRecovery = makeRecovery({
    fromRobotId: 'rbt-1',
    claimedBy: 'staff-a',
    containers: [
      { containerId: 'ctn-1', barcode: 'CTN-0001', holderType: 'STAFF', holderId: 'staff-a', inTrip: true },
      { containerId: 'ctn-2', barcode: 'CTN-0002', holderType: 'STAFF', holderId: 'staff-a', inTrip: false },
      { containerId: 'ctn-3', barcode: 'CTN-0003', holderType: 'ROBOT', holderId: 'rbt-1', inTrip: false },
    ],
  });
  const allScanned = { 'ctn-1': 'CTN-0001', 'ctn-2': 'CTN-0002', 'ctn-3': 'CTN-0003' };

  // Unload only targets containers still physically on the failed robot (excludes already-unloaded ctn-1/ctn-2).
  const unload = recoveryScanProgress(splitRecovery, allScanned, 'unload');
  assert.equal(unload.total, 1);
  assert.deepEqual(plain(unload.scans), [{ containerId: 'ctn-3', barcode: 'CTN-0003' }]);

  // Takeover targets ALL containers held by claimedBy regardless of split-trip inTrip flag.
  const takeover = recoveryScanProgress(splitRecovery, allScanned, 'takeover');
  assert.equal(takeover.total, 2);
  assert.equal(takeover.complete, true);
  assert.deepEqual(plain(takeover.scans), [
    { containerId: 'ctn-1', barcode: 'CTN-0001' },
    { containerId: 'ctn-2', barcode: 'CTN-0002' },
  ]);

  // Transfer still only loads containers belonging to the active split trip.
  const transfer = recoveryScanProgress(splitRecovery, allScanned, 'transfer');
  assert.equal(transfer.total, 1);
  assert.deepEqual(plain(transfer.scans), [{ containerId: 'ctn-1', barcode: 'CTN-0001' }]);

  // Manual disposition is strictly gated by the administrator's decision.
  assert.equal(allowedManualDisposition({ decision: { decision: 'QUARANTINE' } }), 'QUARANTINE_CARGO');
  assert.equal(allowedManualDisposition({ decision: { decision: 'RETURN_TO_STORAGE' } }), 'RETURN_TO_STORAGE');
  assert.equal(allowedManualDisposition({ decision: { decision: 'CANCEL_REMAINING' } }), 'RETURN_TO_STORAGE');
  assert.equal(allowedManualDisposition({ decision: { decision: 'WAIT_FOR_ROBOT' } }), null);
  assert.equal(allowedManualDisposition({ decision: null }), null);

  // Assessment reason says robot cannot move (not repaired).
  assert.match(recoveryActionReasonLabel('recovery_assessment_required'), /cannot move/i);
});
