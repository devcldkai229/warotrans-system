const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');
const plain = (value) => JSON.parse(JSON.stringify(value));

const {
  formatDispatchContainerSummary,
  formatDispatchRoute,
  formatDispatchTimestamp,
  formatPlaceLabel,
  formatWorkflowDisplayName,
} = createLoader()('src/features/transport/dispatchData.ts');

test('formatWorkflowDisplayName normalizes ALL CAPS, underscores, parentheticals, and fallbacks', () => {
  assert.equal(formatWorkflowDisplayName('INBOUND', null), 'Inbound');
  assert.equal(formatWorkflowDisplayName(null, 'OUTBOUND_RETRIEVAL'), 'Outbound Retrieval');
  assert.equal(formatWorkflowDisplayName('Outbound Retrieval', 'OUTBOUND_RETRIEVAL'), 'Outbound Retrieval');
  assert.equal(formatWorkflowDisplayName('Inbound Putaway (Multi-Drop)', 'INBOUND'), 'Inbound Putaway');
  assert.equal(formatWorkflowDisplayName('  ', '  '), 'Transport Movement');
  assert.equal(formatWorkflowDisplayName(undefined, undefined), 'Transport Movement');
});

test('formatDispatchTimestamp formats Today, Yesterday, same-year, cross-year, and invalid dates in EN and VI', () => {
  const now = new Date(2026, 11, 2, 15, 0);
  const todayIso = new Date(2026, 11, 2, 9, 5).toISOString();
  const yesterdayIso = new Date(2026, 11, 1, 15, 9).toISOString();
  const earlierThisYearIso = new Date(2026, 10, 17, 8, 30).toISOString();
  const lastYearIso = new Date(2025, 11, 31, 22, 15).toISOString();

  assert.equal(formatDispatchTimestamp(todayIso, now, 'en'), '09:05');
  assert.equal(formatDispatchTimestamp(todayIso, now, 'vi'), '09:05');

  assert.equal(formatDispatchTimestamp(yesterdayIso, now, 'en'), 'Yesterday · 15:09');
  assert.equal(formatDispatchTimestamp(yesterdayIso, now, 'vi'), 'Hôm qua · 15:09');

  assert.equal(formatDispatchTimestamp(earlierThisYearIso, now, 'en'), '17 Nov · 08:30');
  assert.equal(formatDispatchTimestamp(earlierThisYearIso, now, 'vi'), '17 Thg 11 · 08:30');

  assert.equal(formatDispatchTimestamp(lastYearIso, now, 'en'), '31 Dec 2025');
  assert.equal(formatDispatchTimestamp(lastYearIso, now, 'vi'), '31 Thg 12, 2025');

  assert.equal(formatDispatchTimestamp(null, now, 'en'), '');
  assert.equal(formatDispatchTimestamp('not-a-date', now, 'en'), '');
});

test('formatDispatchRoute resolves PlaceDirectory names, humanizes EP-* codes, and summarizes multi-stop routes', () => {
  const mockPlaces = {
    name: (key, fallback = '—') => {
      if (!key) return fallback;
      if (key === 'EP-INBOUND') return 'Inbound Dock';
      if (key === 'EP-SHELF-B-2') return 'Shelf B-2';
      return key;
    },
  };

  assert.deepEqual(
    plain(
      formatDispatchRoute(
        [
          {
            sourceEndpointCode: 'EP-INBOUND',
            sourceEndpointId: 'ep-1',
            destinationEndpointCode: 'EP-SHELF-B-2',
            destinationEndpointId: 'ep-2',
          },
        ],
        mockPlaces,
      ),
    ),
    { source: 'Inbound Dock', destination: 'Shelf B-2' },
  );

  assert.deepEqual(
    plain(
      formatDispatchRoute(
        [
          {
            sourceEndpointCode: 'EP-INBOUND',
            sourceEndpointId: 'ep-1',
            destinationEndpointCode: 'EP-RACK-C-1',
            destinationEndpointId: 'ep-3',
          },
          {
            sourceEndpointCode: 'EP-INBOUND',
            sourceEndpointId: 'ep-1',
            destinationEndpointCode: 'EP-RACK-C-2',
            destinationEndpointId: 'ep-4',
          },
        ],
        mockPlaces,
      ),
    ),
    { source: 'Inbound Dock', destination: 'Rack C 1 (+1)' },
  );

  assert.deepEqual(plain(formatDispatchRoute([], mockPlaces)), {
    source: 'Pickup',
    destination: 'Drop-off',
  });
});

test('formatDispatchContainerSummary formats single, multi-container, and progress visibility', () => {
  assert.deepEqual(
    plain(
      formatDispatchContainerSummary(
        [{ containerId: 'c1', containerBarcode: 'C261126052', status: 'FAILED' }],
        'FAILED',
      ),
    ),
    { label: 'C261126052', total: 1, completed: 0, showProgress: false },
  );

  assert.deepEqual(
    plain(
      formatDispatchContainerSummary(
        [
          { containerId: 'c1', containerBarcode: 'C261126013', status: 'COMPLETED' },
          { containerId: 'c2', containerBarcode: 'C261126014', status: 'COMPLETED' },
          { containerId: 'c3', containerBarcode: 'C261126015', status: 'FAILED' },
        ],
        'PARTIALLY_COMPLETED',
      ),
    ),
    { label: 'C261126013 (+2)', total: 3, completed: 2, showProgress: true },
  );

  assert.deepEqual(
    plain(
      formatDispatchContainerSummary(
        [
          { containerId: 'c1', containerBarcode: 'C261126013', status: 'COMPLETED' },
          { containerId: 'c2', containerBarcode: 'C261126014', status: 'COMPLETED' },
        ],
        'COMPLETED',
      ),
    ),
    { label: 'C261126013 (+1)', total: 2, completed: 2, showProgress: false },
  );
});

test('formatPlaceLabel normalizes ALL CAPS place names while preserving short codes and mixed case', () => {
  assert.equal(formatPlaceLabel('INBOUND'), 'Inbound');
  assert.equal(formatPlaceLabel('OUTBOUND'), 'Outbound');
  assert.equal(formatPlaceLabel('EP-INBOUND'), 'Inbound');
  assert.equal(formatPlaceLabel('SHELF-B-2'), 'Shelf-B-2');
  assert.equal(formatPlaceLabel('WH-01'), 'WH-01');
  assert.equal(formatPlaceLabel('Shelf B-2'), 'Shelf B-2');
  assert.equal(formatPlaceLabel('   ', 'Pickup'), 'Pickup');
  assert.equal(formatPlaceLabel(null, 'Pickup'), 'Pickup');
});
