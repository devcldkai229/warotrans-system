const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');

const load = createLoader({
  'expo-constants': { default: {} },
  'react-native': { Platform: { OS: 'web' } },
  'src/shared/api/secureStore.ts': {
    getStoredRefreshToken: async () => null,
    saveStoredAccessToken: async () => {},
    saveStoredRefreshToken: async () => {},
    clearAllStoredAuth: async () => {},
  },
}, { atob: globalThis.atob });
const { passwordProblem } = load('src/features/auth/passwordPolicy.ts');
const { sessionIs, canAccessRobot, ROLES } = load('src/shared/auth/roles.ts');
const { resolveMapPreviewUri } = load('src/shared/utils/mapCoordinates.ts');
const { tokenSecondsLeft } = load('src/shared/api/client.ts');

test('the new password follows the backend policy', () => {
  assert.equal(passwordProblem('Brand-New-Pass-42', 'Brand-New-Pass-42', 'sam'), null);
  assert.match(passwordProblem('short1', 'short1', 'sam'), /at least 10/);
  assert.match(passwordProblem('onlyletterslong', 'onlyletterslong', 'sam'), /letter and one digit/);
  assert.match(passwordProblem('i-am-sam-12345', 'i-am-sam-12345', 'sam'), /username/);
  assert.match(passwordProblem('Brand-New-Pass-42', 'Brand-New-Pass-43', 'sam'), /do not match/);
});

test('screens are gated by the role of the account', () => {
  const staff = { role: 'STAFF' };
  assert.equal(sessionIs(staff, ROLES.everyone), true);
  assert.equal(sessionIs(staff, ROLES.adminOrStaff), true);
  assert.equal(sessionIs(staff, ROLES.adminOrTechnician), false);
  const technician = { role: 'TECHNICIAN' };
  assert.equal(sessionIs(technician, ROLES.adminOrTechnician), true);
  assert.equal(sessionIs(technician, ROLES.admin), false);
  assert.equal(sessionIs({ role: 'ADMIN' }, ROLES.adminOrStaff), true);
  assert.equal(sessionIs(null, ROLES.everyone), false);
  assert.equal(sessionIs(staff, ROLES.staffOrTechnician), true);
  assert.equal(sessionIs(technician, ROLES.staffOrTechnician), true);
  assert.equal(sessionIs({ role: 'ADMIN' }, ROLES.staffOrTechnician), false);

  assert.equal(canAccessRobot({ role: 'ADMIN', robotScope: { allRobots: true, robotIds: [] } }, 'rbt-1'), true);
  assert.equal(canAccessRobot({ role: 'TECHNICIAN', robotScope: { allRobots: false, robotIds: ['rbt-1'] } }, 'rbt-1'), true);
  assert.equal(canAccessRobot({ role: 'TECHNICIAN', robotScope: { allRobots: false, robotIds: ['rbt-1'] } }, 'rbt-2'), false);
  assert.equal(canAccessRobot({ role: 'TECHNICIAN' }, 'rbt-2'), true);
  assert.equal(canAccessRobot(null, 'rbt-1'), false);
  assert.equal(canAccessRobot({ role: 'ADMIN' }, null), false);
});

test('backend map files carry the access token, absolute URLs are left alone', () => {
  assert.equal(
    resolveMapPreviewUri('/map-assets/w/m/map-preview.png', 'http://api:5090/', 'tok en'),
    'http://api:5090/map-assets/w/m/map-preview.png?access_token=tok%20en',
  );
  assert.equal(resolveMapPreviewUri('/map-assets/a.png', 'http://api', null), 'http://api/map-assets/a.png');
  assert.equal(resolveMapPreviewUri('https://cdn/x.png', 'http://api', 'tok'), 'https://cdn/x.png');
  assert.equal(resolveMapPreviewUri('pending://map-preview.png', 'http://api', 'tok'), null);
});

test('token lifetime is read from the exp claim', () => {
  const body = Buffer.from(JSON.stringify({ exp: 1_000 })).toString('base64url');
  assert.equal(tokenSecondsLeft(`h.${body}.s`, 900_000), 100);
  assert.equal(tokenSecondsLeft('not-a-jwt'), null);
  assert.equal(tokenSecondsLeft(null), null);
});
