const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');
const plain = (value) => JSON.parse(JSON.stringify(value));

const {
  EMPTY_JOB,
  extractJobCancelReason,
  formatDeadlineCountdown,
  formatHistoryDateHeader,
  formatJobBlockingReason,
  formatDispatchErrorMessage,
  formatJobClockTime,
  formatJobDuration,
  formatJobFailureReason,
  formatIssueDescription,
  formatPlaceDisplayName,
  groupHistoryJobs,
  humanizeEndpointCode,
  humanizeProblemCode,
  mapJobDetailToAppJobItem,
} = createLoader()('src/features/jobs/jobData.ts');

test('formatJobClockTime returns local 24h HH:mm and null for missing or invalid timestamps', () => {
  const sample = new Date(2026, 10, 27, 8, 5).toISOString();
  assert.equal(formatJobClockTime(sample), '08:05');

  const afternoon = new Date(2026, 10, 27, 14, 12).toISOString();
  assert.equal(formatJobClockTime(afternoon), '14:12');

  assert.equal(formatJobClockTime(undefined), null);
  assert.equal(formatJobClockTime(''), null);
  assert.equal(formatJobClockTime('not-a-date'), null);
});

test('formatHistoryDateHeader formats Today, Yesterday, same-year, cross-year, and missing dates in EN and VI', () => {
  const now = new Date(2026, 10, 27, 15, 0);
  const todayIso = new Date(2026, 10, 27, 9, 30).toISOString();
  const yesterdayIso = new Date(2026, 10, 26, 18, 45).toISOString();
  const earlierThisYearIso = new Date(2026, 10, 17, 10, 0).toISOString();
  const lastYearIso = new Date(2025, 11, 31, 22, 15).toISOString();

  assert.equal(formatHistoryDateHeader(todayIso, now, 'en'), 'Today · 27 Nov');
  assert.equal(formatHistoryDateHeader(todayIso, now, 'vi'), 'Hôm nay · 27 Thg 11');

  assert.equal(formatHistoryDateHeader(yesterdayIso, now, 'en'), 'Yesterday · 26 Nov');
  assert.equal(formatHistoryDateHeader(yesterdayIso, now, 'vi'), 'Hôm qua · 26 Thg 11');

  assert.equal(formatHistoryDateHeader(earlierThisYearIso, now, 'en'), '17 Nov');
  assert.equal(formatHistoryDateHeader(earlierThisYearIso, now, 'vi'), '17 Thg 11');

  assert.equal(formatHistoryDateHeader(lastYearIso, now, 'en'), '31 Dec 2025');
  assert.equal(formatHistoryDateHeader(lastYearIso, now, 'vi'), '31 Thg 12, 2025');

  assert.equal(formatHistoryDateHeader(undefined, now, 'en'), 'Earlier');
  assert.equal(formatHistoryDateHeader('invalid', now, 'vi'), 'Trước đó');
});

test('groupHistoryJobs sorts newest-first by completedAt/createdAtUtc and keeps invalid timestamps under Earlier', () => {
  const now = new Date(2026, 10, 27, 15, 0);
  const makeJob = (id, overrides = {}) => ({
    ...EMPTY_JOB,
    id,
    jobNo: id,
    status: 'COMPLETED',
    ...overrides,
  });

  const jobs = [
    makeJob('job-older', {
      completedAt: new Date(2026, 10, 17, 11, 20).toISOString(),
      createdAtUtc: new Date(2026, 10, 17, 11, 0).toISOString(),
    }),
    makeJob('job-no-ts', {
      completedAt: undefined,
      createdAtUtc: '',
    }),
    makeJob('job-today-early', {
      completedAt: undefined,
      createdAtUtc: new Date(2026, 10, 27, 8, 15).toISOString(),
    }),
    makeJob('job-today-late', {
      completedAt: new Date(2026, 10, 27, 14, 5).toISOString(),
      createdAtUtc: new Date(2026, 10, 27, 13, 50).toISOString(),
    }),
  ];

  const rows = groupHistoryJobs(jobs, now, 'vi');
  assert.deepEqual(
    plain(rows.map((row) => (row.type === 'date' ? `DATE:${row.label}` : `JOB:${row.job.id}`))),
    [
      'DATE:Hôm nay · 27 Thg 11',
      'JOB:job-today-late',
      'JOB:job-today-early',
      'DATE:17 Thg 11',
      'JOB:job-older',
      'DATE:Trước đó',
      'JOB:job-no-ts',
    ],
  );
});

test('humanizeEndpointCode and formatPlaceDisplayName avoid leaking raw EP-* codes', () => {
  assert.equal(humanizeEndpointCode('EP-SHELF-B-2'), 'Shelf B 2');
  assert.equal(humanizeEndpointCode('EP-OUTBOUND'), 'Outbound');
  assert.equal(humanizeEndpointCode('Shelf C 1'), 'Shelf C 1');
  assert.equal(humanizeEndpointCode(undefined, 'Pickup'), 'Pickup');

  const mockPlaces = {
    name: (key, fallback = '—') => {
      if (!key) return fallback;
      if (key === 'EP-SHELF-A-1') return 'Shelf A 1';
      return key;
    },
  };
  assert.equal(formatPlaceDisplayName(mockPlaces, 'EP-SHELF-A-1'), 'Shelf A 1');
  assert.equal(formatPlaceDisplayName(mockPlaces, 'EP-SHELF-B-2'), 'Shelf B 2');
  assert.equal(formatPlaceDisplayName(mockPlaces, undefined, 'Drop-off'), 'Drop-off');
});

test('formatJobDuration, extractJobCancelReason, formatDeadlineCountdown, and humanizeProblemCode', () => {
  assert.equal(formatJobDuration('2026-11-27T10:00:00Z', '2026-11-27T10:03:12Z', 'en'), '3m 12s');
  assert.equal(formatJobDuration('2026-11-27T10:00:00Z', '2026-11-27T10:03:12Z', 'vi'), '3p 12s');
  assert.equal(formatJobDuration('2026-11-27T10:00:00Z', '2026-11-27T10:00:35Z', 'vi'), '35s');
  assert.equal(formatJobDuration('2026-11-27T10:00:00Z', '2026-11-27T12:05:00Z', 'vi'), '2g 5p');
  assert.equal(
    formatJobBlockingReason('waits_for_robot: RBT-001 (robot_busy)'),
    'Waiting for RBT-001 (Running another job)',
  );
  assert.equal(
    formatJobBlockingReason(
      'no_robot_available: RBT-001 robot_not_available, robot_busy; RBT-002 robot_not_available, robot_busy',
    ),
    'No robot available right now: RBT-001 (Running another job); RBT-002 (Running another job)',
  );
  assert.equal(
    formatJobBlockingReason('robots_taken: RBT-001 → J141226001'),
    'Robots assigned to other work: RBT-001 → J141226001',
  );
  assert.equal(
    formatDispatchErrorMessage(
      "No robot on the Job's map version is eligible to take this Job: RBT-001 robot_not_available, robot_busy",
    ),
    'No robot available right now: RBT-001 (Running another job)',
  );
  assert.equal(formatJobDuration('2026-11-27T10:00:00Z', '2026-11-27T10:00:42Z', 'en'), '42s');
  assert.equal(formatJobDuration('2026-11-27T10:05:00Z', '2026-11-27T10:00:00Z', 'en'), null);

  assert.equal(
    extractJobCancelReason({
      failureMessage: null,
      tasks: [
        { steps: [{ status: 'CANCELLED', errorMessage: 'Transport request cancelled: tạo nhầm' }] },
      ],
    }),
    'Transport request cancelled: tạo nhầm',
  );
  assert.equal(
    extractJobCancelReason({ failureMessage: 'Cancelled by supervisor', tasks: [] }),
    'Cancelled by supervisor',
  );

  const nowMs = Date.parse('2026-11-27T10:00:00Z');
  assert.deepEqual(
    plain(formatDeadlineCountdown('2026-11-27T10:00:54Z', nowMs, 'en')),
    { text: '00:54 left', urgent: false, expired: false },
  );
  assert.deepEqual(
    plain(formatDeadlineCountdown('2026-11-27T10:00:20Z', nowMs, 'vi')),
    { text: 'Còn 00:20', urgent: true, expired: false },
  );
  assert.deepEqual(
    plain(formatDeadlineCountdown('2026-11-27T09:59:50Z', nowMs, 'vi')),
    { text: 'Quá hạn', urgent: true, expired: true },
  );

  assert.equal(humanizeProblemCode('WRONG_CONTAINER'), 'Wrong Container');
  assert.equal(humanizeProblemCode('MISSING_CONTAINER'), 'Missing Container');
  assert.equal(humanizeProblemCode('CUSTOM_STOP_TIMEOUT'), 'Custom Stop Timeout');

  assert.equal(
    formatJobFailureReason(
      'payload_resolved_manually',
      'Every container failed: Payload recovery: taken off by hand, to be returned to storage.',
    ),
    'Cargo was removed from this job to return to storage.',
  );
  assert.equal(
    formatJobFailureReason(
      'payload_resolved_manually',
      'Payload recovery: taken off by hand and quarantined.',
    ),
    'Cargo was removed from this job and quarantined.',
  );
  assert.equal(
    formatJobFailureReason('operator_paused', 'Pallet blocking aisle'),
    'Pallet blocking aisle',
  );

  assert.equal(
    formatIssueDescription(
      'Payload recovery: taken off by hand, to be returned to storage. Taken off Job J011226009 after its robot failed (RETURN_TO_STORAGE). Resolve this issue with the shelf it goes back to.',
      'OTHER',
    ),
    'Cargo removed from job to return to storage.',
  );
  assert.equal(
    formatIssueDescription('[CONTAINER_DAMAGED] Staff reported CONTAINER_DAMAGED on job J011226009', 'CONTAINER_DAMAGED'),
    null,
  );
  assert.equal(
    formatIssueDescription('[CONTAINER_DAMAGED] Cracked corner', 'CONTAINER_DAMAGED'),
    'Cracked corner',
  );
  assert.equal(
    formatIssueDescription(
      'CONTENTS_DAMAGED: wet corner. Taken off Job J201226001 at "Confirm Quality Inspection". It was on the robot: set down at this stop and held here.',
      'CONTENTS_DAMAGED',
    ),
    'wet corner. It was on the robot: set down at this stop and held here.',
  );
  assert.equal(
    formatIssueDescription(
      'PACKAGING_DEFECT: Packaging defect. Taken off Job J201226001 at "Confirm Quality Inspection". It was not picked up: left where it is and held there.',
      'PACKAGING_DEFECT',
    ),
    'It was not picked up: left where it is and held there.',
  );
  assert.equal(
    formatIssueDescription('[AMR_PATH_BLOCKED] Staff reported AMR_PATH_BLOCKED on job J011226009', null),
    'AMR Path Blocked',
  );
});

test('mapJobDetailToAppJobItem preserves FAILED and CANCELLED container actions and failure notes', () => {
  const mapped = mapJobDetailToAppJobItem({
    id: 'job-1',
    jobNo: 'J131226001',
    mapVersionId: 'map-1',
    workflowId: 'wf-1',
    status: 'CANCELLED',
    createdAt: '2026-12-13T10:00:00Z',
    tasks: [],
    containers: [
      { id: 'jc-1', containerId: 'c-1', slotNo: 1, status: 'FAILED', failureCode: 'handover_failed', failureMessage: 'Damaged box' },
      { id: 'jc-2', containerId: 'c-2', slotNo: 2, status: 'CANCELLED' },
      { id: 'jc-3', containerId: 'c-3', slotNo: 3, status: 'DELIVERED' },
    ],
    contextValues: {},
  });
  assert.deepEqual(
    plain(mapped.containers.map((c) => [c.containerId, c.action, c.failureCode ?? null, c.failureMessage ?? null])),
    [
      ['c-1', 'FAILED', 'handover_failed', 'Damaged box'],
      ['c-2', 'CANCELLED', null, null],
      ['c-3', 'DELIVERED', null, null],
    ],
  );
});

test('mapJobDetailToAppJobItem preserves tripNo, tripCount, and step confirmedByName', () => {
  const mapped = mapJobDetailToAppJobItem({
    id: 'job-trip-1',
    jobNo: 'J141226009',
    mapVersionId: 'map-1',
    workflowId: 'wf-1',
    status: 'RUNNING',
    tripNo: 1,
    tripCount: 3,
    createdAt: '2026-12-14T10:00:00Z',
    tasks: [
      {
        id: 't-1',
        jobId: 'job-trip-1',
        workflowTaskId: 'wt-1',
        sequenceNo: 1,
        status: 'COMPLETED',
        contextValues: { stopAction: 'PICKUP', stopEndpointCode: 'INBOUND' },
        steps: [
          {
            id: 's-1',
            jobTaskId: 't-1',
            workflowStepId: 'ws-1',
            workflowStepKey: 'pickup_confirm',
            operationCode: 'PICKUP_CONFIRM',
            stepType: 'HUMAN_INTERACTION',
            sequenceNo: 1,
            status: 'COMPLETED',
            confirmedByName: 'Warehouse Staff',
          },
        ],
      },
    ],
    containers: [],
    contextValues: {},
  });
  assert.equal(mapped.tripNo, 1);
  assert.equal(mapped.tripCount, 3);
  assert.equal(mapped.tasks[0].steps[0].confirmedByName, 'Warehouse Staff');
});
