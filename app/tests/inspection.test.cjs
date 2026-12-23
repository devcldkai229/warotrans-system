const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const load = apiFetch => createLoader({
  'src/shared/api/client.ts': { apiFetch, ApiError, getAccessToken: () => 'token' },
});

const row = (overrides = {}) => ({
  id: 'case-1', status: 'AWAITING_REPORT', transportRequestId: 'r1', containerId: 'c1', barcode: 'WT-CTN-1', contentsQuantity: 10,
  beforePhotos: 1, afterPhotos: 1, defects: ['CONTENTS_DAMAGED'], allowedDispositions: ['ADJUST_QUANTITY', 'REPACK', 'SCRAP'],
  issueId: 'i1', actions: ['REPORT'], ...overrides,
});
const form = (overrides = {}) => ({ disposition: 'REPACK', note: 'new box', scanned: 'wt-ctn-1', quantity: '', ...overrides });

test('a report needs both photos, the box itself and a note', () => {
  const { reportBlock } = load(async () => null)('src/features/inspection/inspectionData.ts');
  assert.equal(reportBlock(row(), form()), null);
  assert.match(reportBlock(row({ beforePhotos: 0 }), form()), /photo of the problem/);
  assert.match(reportBlock(row({ afterPhotos: 0 }), form()), /after they were dealt with/);
  assert.match(reportBlock(row(), form({ scanned: 'WT-CTN-2' })), /barcode of this package/);
  assert.match(reportBlock(row(), form({ note: ' ' })), /found and did/);
  // A lost box has no photo and no label.
  assert.equal(reportBlock(row({ beforePhotos: 0, afterPhotos: 0 }), form({ disposition: 'LOST', scanned: '' })), null);
});

test('partly damaged goods keep fewer than before, typed with a comma or a point', () => {
  const { reportBlock, parseQuantity } = load(async () => null)('src/features/inspection/inspectionData.ts');
  assert.equal(parseQuantity('1,5'), 1.5);
  assert.equal(reportBlock(row(), form({ disposition: 'ADJUST_QUANTITY', quantity: '9' })), null);
  assert.match(reportBlock(row(), form({ disposition: 'ADJUST_QUANTITY', quantity: '10' })), /fewer goods than the 10/);
  assert.match(reportBlock(row(), form({ disposition: 'ADJUST_QUANTITY', quantity: '' })), /above 0/);
});

test('a shelf and a point are shown by name, an unknown code as it is', () => {
  const { placeName } = load(async () => null)('src/features/inspection/inspectionData.ts');
  const places = { locations: [{ code: 'SHELF-A-1262611', name: 'SHELF-A-1' }], name: (code, fallback) => (code === 'EP-QC' ? 'Inspection' : fallback) };
  assert.equal(placeName(places, 'SHELF-A-1262611'), 'SHELF-A-1');
  assert.equal(placeName(places, 'EP-QC'), 'Inspection');
  assert.equal(placeName(places, 'EP-X'), 'EP-X');
  assert.equal(placeName(places, null), '—');
});

test('only cleared packages of the same request share a trip', () => {
  const { sameTrip } = load(async () => null)('src/features/inspection/inspectionData.ts');
  const all = [
    row({ actions: ['REDELIVER'] }),
    row({ id: 'case-2', actions: ['REDELIVER'] }),
    row({ id: 'case-3', actions: ['REPORT'] }),
    row({ id: 'case-4', transportRequestId: 'r2', actions: ['REDELIVER'] }),
  ];
  assert.deepEqual(Array.from(sameTrip(all[0], all), item => item.id), ['case-2']);
});

test('a photo is sent with its stage and once more when the issue changed in between', async () => {
  let version = 3;
  const sent = [];
  const api = load(async (path, init) => {
    if (init?.method !== 'POST') return { id: 'i1', version };
    sent.push(path);
    if (sent.length === 1) { version = 4; throw new ApiError(409, 'issue_version_conflict', 'changed'); }
    return { id: 'i1', version: 5 };
  })('src/shared/api/inspectionApi.ts');
  const photo = { photoId: 'p1', bytes: new Uint8Array([0xff, 0xd8, 0xff, 1]), mimeType: 'image/jpeg', uri: 'file://p1' };
  const updated = await api.uploadInspectionPhoto('i1', photo, 'BEFORE');
  assert.equal(updated.version, 5);
  assert.match(sent[0], /photoId=p1&expectedVersion=3&stage=BEFORE/);
  assert.match(sent[1], /photoId=p1&expectedVersion=4&stage=BEFORE/);
});

test('the case of a failed box is waited for until its issue exists, and not for ever', async () => {
  const answers = [[], [row({ issueId: null })], [row()]];
  let waits = 0;
  const api = load(async () => ({ total: 1, items: answers.shift() ?? [] }))('src/shared/api/inspectionApi.ts');
  assert.equal((await api.findOpenInspectionCase('c1', async () => { waits += 1; })).issueId, 'i1');
  assert.equal(waits, 2);
  assert.equal(await api.findOpenInspectionCase('c1', async () => undefined, 3), null);
});

test('polling for the failed box survives a transient network error and still finds the issue', async () => {
  let attempt = 0;
  const api = load(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('network reset');
    return { total: 1, items: [row()] };
  })('src/shared/api/inspectionApi.ts');
  assert.equal((await api.findOpenInspectionCase('c1', async () => undefined, 3))?.issueId, 'i1');
  assert.equal(attempt, 2);
});

test('its notifications read in plain words in both languages and open the case', () => {
  const loader = load(async () => null);
  const i18n = loader('src/shared/i18n.ts');
  const notification = {
    title: 'WT-CTN-1 failed the quality inspection',
    content: 'Problem: CONTENTS_DAMAGED, PACKAGING_DEFECT.\nIt is held at EP-QC (request TR-1).\nNote: wet box',
  };
  i18n.setLanguageForTests('en');
  assert.match(i18n.localizedNotificationText(notification).content, /^Problem: Contents damaged, Packaging or seal broken\.\n/);
  i18n.setLanguageForTests('vi');
  const vi = i18n.localizedNotificationText(notification);
  assert.equal(vi.title, 'WT-CTN-1 không đạt kiểm tra chất lượng');
  assert.match(vi.content, /^Lỗi: .*\nKiện đang giữ ở EP-QC \(yêu cầu TR-1\)\.\nGhi chú: wet box$/);
  assert.doesNotMatch(vi.content, /CONTENTS_DAMAGED|failed|held/);
  assert.doesNotMatch(
    i18n.localizedNotificationText({ title: 'Approve the inspection report of B1', content: 'The report says SCRAP: the goods leave the stock (request TR-1).\nApprove it or send it back.' }).content,
    /SCRAP|report|Approve/,
  );

  const { notificationDestination } = loader('src/shared/realtime/notificationInbox.ts');
  const item = { entityType: 'INSPECTION', entityId: 'case-1', kind: 'INSPECTION_OPENED' };
  const target = notificationDestination(item, { role: 'STAFF' });
  assert.equal(target.screen, 'inspection_case');
  assert.equal(target.params.caseId, 'case-1');
  assert.equal(notificationDestination(item, { role: 'TECHNICIAN' }), null);
});
