/*
 * Real-robot E2E driven through the MOBILE app's own API modules (app/src/shared/api), signed in as `staff`.
 *
 *   node tools/mobile_e2e/robot2_mobile_run.cjs <plan.json> <result.json>
 *
 * plan.json: { "api": "http://127.0.0.1:5090", "username": "staff", "robotCode": "RBT-002",   (password: env WARO_MOBILE_PW)
 *              "requests": [{ "name": "...", "body": <CreateTransportRequestBody> }], "stopResumeIn": "<name>" | null }
 *
 * What the phone does, in order: sign in, create + queue each request (the composer's submitDispatch), follow the Job,
 * confirm every waiting person step (pickup / drop-off with the container's barcode, quality inspection PASSED), and,
 * for the request named in stopResumeIn, STOP the robot while it drives and RESUME it. Meanwhile the realtime hub the
 * app uses (/hubs/notifications) is listened to: robotTelemetryUpdated events of the robot are counted and timed.
 */
const fs = require('node:fs');
const path = require('node:path');

const appDir = path.resolve(__dirname, '..', '..', 'app');
const createLoader = require(path.join(appDir, 'tests', 'load-module.cjs'));
const signalR = require(path.join(appDir, 'node_modules', '@microsoft', 'signalr'));

const [planPath, resultPath] = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));

const stubs = {
  'react-native': {
    Platform: { OS: 'web', select: (o) => (o.web ?? o.default) },
    NativeModules: {},
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  },
  'expo-constants': { __esModule: true, default: { expoConfig: null, expoGoConfig: null } },
  'expo-secure-store': { getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} },
};
const load = createLoader(stubs, { fetch, process: { env: { EXPO_PUBLIC_API_URL: plan.api } } });
const client = load('src/shared/api/client.ts');
const identity = load('src/shared/api/identityApi.ts');
const transport = load('src/shared/api/transportApi.ts');
const execution = load('src/shared/api/executionApi.ts');
const fleet = load('src/shared/api/fleetApi.ts');
const { submitDispatch } = load('src/features/transport/dispatchSubmission.ts');
const { startQueuedJobs } = load('src/features/transport/startQueuedJobs.ts');

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

async function main() {
  const session = await identity.loginWithCredentials(plan.username, process.env.WARO_MOBILE_PW || '');
  client.setAccessToken(session.accessToken);
  log(`signed in on the mobile API as ${plan.username} (${session.role || session.account?.role || '?'})`);

  const robots = (await fleet.listRobots({})).items;
  const robot = robots.find((r) => r.code === plan.robotCode);
  if (!robot) throw new Error(`robot ${plan.robotCode} not found`);
  for (const r of robots) log(`robot ${r.code}: online=${r.isOnline} status=${r.status} localization=${r.localizationStatus}`);

  // Realtime: the app's hub, the robot's telemetry stream.
  const telemetry = { count: 0, first: null, last: null, maxGapS: 0, gaps: [] };
  const hub = new signalR.HubConnectionBuilder()
    .withUrl(`${plan.api}/hubs/notifications`, { accessTokenFactory: () => client.getAccessToken() })
    .configureLogging(signalR.LogLevel.Warning)
    .build();
  hub.on('robotTelemetryUpdated', (e) => {
    const code = e?.robotCode || e?.code;
    const id = e?.robotId || e?.id;
    if (code !== plan.robotCode && id !== robot.id) return;
    const now = Date.now();
    if (telemetry.last) {
      const gap = (now - telemetry.last) / 1000;
      telemetry.maxGapS = Math.max(telemetry.maxGapS, gap);
      telemetry.gaps.push(gap);
    }
    telemetry.first ??= now;
    telemetry.last = now;
    telemetry.count += 1;
  });
  for (const ev of ['jobUpdated', 'transportRequestUpdated', 'robotConnectivityChanged', 'robotHealthUpdated', 'trafficUpdated']) hub.on(ev, () => {});
  await hub.start();
  log('realtime hub connected (/hubs/notifications)');

  const results = [];
  // Jobs already running (a run that stopped half way): resume a PAUSED one from the phone and follow it.
  for (const f of plan.follow || []) {
    log(`=== ${f.name} (following ${f.jobIds.length} job(s) already out)`);
    for (const id of f.jobIds) {
      const j = await execution.getJobDetail(id);
      if (j.status === 'PAUSED') { await execution.resumeJob(id, null); log(`  ${j.jobNo} resumed from mobile (staff)`); }
    }
    results.push(await runJobs(f, f.jobIds, f.name, null));
  }
  for (const req of plan.requests) {
    log(`=== ${req.name}`);
    const submitted = await submitDispatch(req.body, true);
    if (submitted.queueError) throw new Error(`queue failed: ${submitted.queueError}`);
    const tr = await transport.getTransportRequest(submitted.created.id);
    const jobIds = (submitted.queued?.jobs || []).map((j) => j.jobId);
    log(`created + queued from mobile: TR ${tr.requestCode || tr.code || tr.id} (${req.body.details.length} box(es)), jobs ${jobIds.length}`);
    // "Create And Start" on the phone: the first trip goes into the robot queue, the dispatcher picks the robot.
    const startedJobs = await startQueuedJobs((submitted.queued?.jobs || []).map((j) => ({ jobId: j.jobId, jobNo: j.jobNo })));
    for (const s of startedJobs) log(`started from mobile: ${s.jobNo} -> ${s.robot || 'waiting for a robot'}${s.error ? ' ERROR ' + s.error : ''}`);
    results.push(await runJobs(req, jobIds, tr.requestCode || tr.id, req.name === plan.stopResumeIn ? true : null));
  }
  await finish(results);
  return;

  async function runJobs(req, jobIds, trCode, wantStop) {
    const started = Date.now();
    const telemetryAtStart = telemetry.count;
    const confirmed = [];
    let stopTested = !wantStop;
    let stopInfo = null;
    const seen = {};
    let states = {};
    while (Date.now() - started < 1500 * 1000) {
      states = {};
      for (const id of jobIds) states[id] = await execution.getJobDetail(id);
      // Handover stops (pickup / drop-off of every box at a stop together), as HandoverStopCard on the phone:
      // claim -> begin -> scan each container -> confirm.
      try {
        const stops = (await execution.listHandoverStops({})).filter((st) => jobIds.includes(st.jobId));
        for (const st of stops) {
          const allowed = (a) => (st.availableActions || []).some((x) => x.action === a && x.allowed);
          try {
            if (allowed('CLAIM')) { await execution.claimHandoverStop(st.jobId, st.id, st.moveId, st.version); log(`  handover ${st.action} claimed from mobile`); continue; }
            if (allowed('BEGIN')) { await execution.beginHandoverStop(st.jobId, st.id, st.moveId, st.version); log(`  handover ${st.action} begun from mobile`); continue; }
            if (allowed('CONFIRM')) {
              const scans = st.containers.map((c) => ({ containerId: c.containerId, barcode: c.barcode || req.barcodes?.[c.containerId] }));
              await execution.confirmHandoverStop(st.jobId, st.id, st.moveId, st.version, scans);
              confirmed.push({ step: `HANDOVER_${st.action}`, container: scans.map((x) => x.barcode).join(',') });
              log(`  handover ${st.action} confirmed from mobile: ${scans.length} container(s) scanned (${scans.map((x) => x.barcode).join(', ')})`);
            }
          } catch (err) {
            log(`  handover ${st.action}: ${err.message}`);
          }
        }
      } catch (err) {
        log(`  handover stops not read: ${err.message}`);
      }
      for (const [id, j] of Object.entries(states)) {
        const line = `${j.status} ${j.completedSteps ?? '?'}/${j.totalSteps ?? '?'}`;
        if (seen[id] !== line) { seen[id] = line; log(`  ${j.jobNo} ${line}`); }
        for (const task of j.tasks || []) {
          for (const s of task.steps || []) {
            if (s.status !== 'WAITING' || s.stepType !== 'HUMAN_INTERACTION') continue;
            const containerId = s.resolvedInputs?.containerId || task.containerId || null;
            const inspection = s.operationCode === 'INSPECTION_CONFIRM' || String(s.stepKey).includes('INSPECTION');
            try {
              if (inspection) {
                await execution.confirmInspection(s.id, 'PASSED', 'mobile E2E QI', null, null, []);
                confirmed.push({ step: s.stepKey, container: 'all' });
                log(`  confirmed from mobile: ${s.name || s.stepKey} PASSED`);
              } else if (containerId) {
                const box = (j.containers || []).find((c) => c.containerId === containerId);
                const barcode = req.barcodes?.[containerId] || null;
                await execution.confirmHandover({ jobStepId: s.id, containerId, scannedContainerBarcode: barcode, note: 'mobile E2E staff' });
                confirmed.push({ step: s.stepKey, container: barcode || containerId });
                log(`  confirmed from mobile: ${s.name || s.stepKey} ${barcode || containerId.slice(0, 8)}${box ? '' : ''}`);
              }
            } catch (err) {
              if (!/handover stop/i.test(err.message)) log(`  confirm skipped (${s.stepKey}): ${err.message}`);
            }
          }
        }
      }
      // Robot command from the phone: STOP while it drives, then RESUME.
      if (!stopTested) {
        const r = await fleet.getRobot(robot.id);
        const moving = Math.abs(r.linearVelocity || 0) > 0.05 || r.navigationStatus === 'NAVIGATING';
        if (moving && Date.now() - started > 15000) {
          const before = { x: r.poseX, y: r.poseY };
          const stop = await fleet.stopRobot(robot.id, 'STOP', 'mobile E2E: STOP from the phone');
          log(`  STOP sent from mobile: hold=${stop.motionHold ?? stop.held ?? JSON.stringify(stop).slice(0, 80)}`);
          await sleep(4000);
          const held = await fleet.getRobot(robot.id);
          const drift = Math.hypot(held.poseX - before.x, held.poseY - before.y);
          await sleep(2000);
          const held2 = await fleet.getRobot(robot.id);
          const still = Math.hypot(held2.poseX - held.poseX, held2.poseY - held.poseY);
          // RESUME needs robot.configure (technician / admin), by design: staff stops, a technician releases.
          const staffToken = client.getAccessToken();
          const sup = await identity.loginWithCredentials(plan.supervisor, process.env.WARO_MOBILE_SUP_PW || '');
          client.setAccessToken(sup.accessToken);
          const resume = await fleet.resumeRobotMotion(robot.id);
          client.setAccessToken(staffToken);
          log(`  RESUME sent from mobile as ${plan.supervisor}: motionHeld=${resume.motionHeld}; moved ${still.toFixed(3)} m while held`);
          for (const id of jobIds) {
            const j = await execution.getJobDetail(id);
            if (j.status === 'PAUSED') { await execution.resumeJob(id, null); log(`  ${j.jobNo} resumed from mobile (staff)`); }
          }
          stopInfo = { stoppedWithinM: Number(drift.toFixed(3)), movedWhileHeldM: Number(still.toFixed(3)) };
          stopTested = true;
        }
      }
      if (Object.values(states).length && Object.values(states).every((j) => TERMINAL.has(j.status))) break;
      await sleep(1000);
    }
    const seconds = (Date.now() - started) / 1000;
    const events = telemetry.count - telemetryAtStart;
    const res = {
      name: req.name, tr: trCode, seconds: Number(seconds.toFixed(1)),
      jobs: Object.values(states).map((j) => ({ jobNo: j.jobNo, status: j.status, robot: plan.robotCode })),
      confirmations: confirmed.length, telemetryEvents: events, telemetryHz: Number((events / seconds).toFixed(2)),
      stopResume: stopInfo, pass: Object.values(states).every((j) => j.status === 'COMPLETED'),
    };
    log(`  -> ${res.pass ? 'PASS' : 'FAIL'} ${res.seconds}s, ${res.confirmations} confirmation(s) from mobile, telemetry ${res.telemetryHz} Hz`);
    // Back home before the next one.
    for (let i = 0; i < 60; i++) {
      const r = await fleet.getRobot(robot.id);
      if (r.status === 'AVAILABLE' && Math.abs(r.linearVelocity || 0) < 0.01) break;
      await sleep(2000);
    }
    return res;
  }

  async function finish(results) {
  const gaps = telemetry.gaps.slice().sort((a, b) => a - b);
  const out = {
    results,
    telemetry: { events: telemetry.count, maxGapS: Number(telemetry.maxGapS.toFixed(2)),
      medianGapS: gaps.length ? Number(gaps[Math.floor(gaps.length / 2)].toFixed(2)) : null },
  };
  fs.writeFileSync(resultPath, JSON.stringify(out, null, 1));
  log('SUMMARY ' + JSON.stringify(out));
  await hub.stop();
  }
}

main().catch((err) => { console.error('FAILED', err?.status ?? '', err?.code ?? '', err?.message || err); process.exit(1); });
