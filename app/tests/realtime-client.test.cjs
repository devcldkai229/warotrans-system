const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');

function createSignalRMock() {
  const created = [];
  const HubConnectionState = {
    Disconnected: 'Disconnected',
    Connecting: 'Connecting',
    Connected: 'Connected',
    Disconnecting: 'Disconnecting',
    Reconnecting: 'Reconnecting',
  };

  class FakeConnection {
    constructor() {
      this.state = HubConnectionState.Disconnected;
      this.handlers = new Map();
      this.reconnectingCbs = [];
      this.reconnectedCbs = [];
      this.closeCbs = [];
      this.stopCalls = 0;
      this.startCalls = 0;
      created.push(this);
    }
    on(event, fn) {
      this.handlers.set(event, fn);
    }
    onreconnecting(fn) {
      this.reconnectingCbs.push(fn);
    }
    onreconnected(fn) {
      this.reconnectedCbs.push(fn);
    }
    onclose(fn) {
      this.closeCbs.push(fn);
    }
    async start() {
      this.startCalls += 1;
      this.state = HubConnectionState.Connected;
    }
    async stop() {
      this.stopCalls += 1;
      this.state = HubConnectionState.Disconnected;
    }
    emit(event, payload) {
      const fn = this.handlers.get(event);
      if (fn) fn(payload);
    }
  }

  class HubConnectionBuilder {
    withUrl() { return this; }
    withAutomaticReconnect() { return this; }
    configureLogging() { return this; }
    build() { return new FakeConnection(); }
  }

  return {
    created,
    HubConnectionState,
    signalrModule: {
      HubConnectionBuilder,
      HubConnectionState,
      LogLevel: { None: 6 },
      HttpTransportType: { WebSockets: 1, LongPolling: 4 },
    },
  };
}

test('realtimeClient does not spawn duplicate HubConnections while Reconnecting and guards stale callbacks', async () => {
  const mock = createSignalRMock();
  let token = 'tok-user-a';
  const load = createLoader({
    '@microsoft/signalr': mock.signalrModule,
    'src/shared/api/client.ts': {
      getApiBaseUrl: () => 'https://synctis.in',
      getAccessToken: () => token,
      getBearerToken: () => token,
      getFreshAccessToken: async () => token,
    },
  });

  const { realtimeClient } = load('src/shared/realtime/realtimeClient.ts');
  const states = [];
  const receivedJobs = [];
  realtimeClient.onConnectionStateChange((connected) => states.push(connected));
  realtimeClient.onJobUpdated((event) => receivedJobs.push(event));

  await realtimeClient.start();
  assert.equal(mock.created.length, 1);
  assert.equal(realtimeClient.isConnected, true);

  // Simulate SignalR entering Reconnecting during Wi-Fi drop > 10s, while context retries start()
  const first = mock.created[0];
  first.state = mock.HubConnectionState.Reconnecting;
  first.reconnectingCbs.forEach((cb) => cb());
  assert.equal(realtimeClient.isConnected, false);

  await realtimeClient.start();
  await realtimeClient.start();
  assert.equal(mock.created.length, 1, 'start() during Reconnecting must reuse existing connection');

  // Stop (logout) and start a new connection (User B); stale callbacks from connection #1 must be ignored
  await realtimeClient.stop();
  assert.equal(first.stopCalls, 1);
  token = 'tok-user-b';
  await realtimeClient.start();
  assert.equal(mock.created.length, 2);
  const second = mock.created[1];

  first.emit('jobUpdated', { jobId: 'leaked-user-a', kind: 'job', status: 'RUNNING' });
  first.closeCbs.forEach((cb) => cb());
  assert.deepEqual(receivedJobs, [], 'events from stopped connection must not reach listeners');
  assert.equal(realtimeClient.isConnected, true, 'onclose from old connection must not flip current connection offline');

  second.emit('jobUpdated', { jobId: 'valid-user-b', kind: 'job', status: 'RUNNING' });
  assert.equal(receivedJobs.length, 1);
  assert.equal(receivedJobs[0].jobId, 'valid-user-b');

  // When the active connection closes after reconnect exhaustion, a subsequent start() creates a fresh one
  second.state = mock.HubConnectionState.Disconnected;
  second.closeCbs.forEach((cb) => cb());
  assert.equal(realtimeClient.isConnected, false);
  await realtimeClient.start();
  assert.equal(mock.created.length, 3);
});
