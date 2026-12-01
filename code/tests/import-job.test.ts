import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRelayServer } from '../src/server.ts';
import { QoderAdapter } from '../src/infrastructure/adapters/qoder.ts';
import { fixturesRoot } from './helpers.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('import job: cancel after a source still extracts and keeps candidates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-job-'));
  let releaseSecondSource: (() => void) | undefined;
  const pauseSecondSource = new Promise<void>((resolve) => {
    releaseSecondSource = resolve;
  });
  let secondSourceReached = false;
  const source = { id: 'qoder' as const, name: 'Qoder', adapter: new QoderAdapter(), roots: [join(fixturesRoot, 'qoder')] };
  const relay = createRelayServer({
    dbPath: join(root, 'relay.db'),
    demoRoot: root,
    watch: false,
    autoSources: () => [source, source],
    importJobHooks: {
      beforeSource: async (_source, index) => {
        if (index === 1) {
          secondSourceReached = true;
          await pauseSecondSource;
        }
      },
    },
  });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const port = (relay.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (path: string, options?: RequestInit) => {
    const response = await fetch(base + path, {
      headers: { 'content-type': 'application/json' },
      ...options,
    });
    const body = await response.json();
    assert.ok(response.ok, `${path} -> ${response.status}: ${JSON.stringify(body)}`);
    return body as any;
  };
  try {
    const job = await call('/api/import/jobs', { method: 'POST', body: JSON.stringify({ auto: true }) });
    for (let i = 0; i < 100 && !secondSourceReached; i += 1) await sleep(10);
    assert.equal(secondSourceReached, true);
    const current = await call(`/api/import/job?jobId=${encodeURIComponent(job.id)}`);
    assert.equal(current.completed, 1);
    assert.ok(current.events > 0);
    const cancelled = await call('/api/import/job/cancel', {
      method: 'POST',
      body: JSON.stringify({ jobId: job.id }),
    });
    assert.equal(cancelled.cancelled, true);
    releaseSecondSource?.();
    let finished: any;
    for (let i = 0; i < 100; i += 1) {
      finished = await call(`/api/import/job?jobId=${encodeURIComponent(job.id)}`);
      if (finished.status !== 'running') break;
      await sleep(10);
    }
    assert.equal(finished.status, 'cancelled');
    const workspace = relay.store.listWorkspaces().find((item) => item.rootPath === '/tmp/relay-demo');
    assert.ok(workspace);
    assert.ok(relay.store.listCandidates(workspace.id).length > 0);
  } finally {
    await relay.close();
  }
});

test('import preview counts sessions/events/redactions without writing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-preview-'));
  const source = { id: 'qoder' as const, name: 'Qoder', adapter: new QoderAdapter(), roots: [join(fixturesRoot, 'qoder')] };
  const relay = createRelayServer({
    dbPath: join(root, 'relay.db'),
    demoRoot: root,
    watch: false,
    autoSources: () => [source],
  });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const port = (relay.server.address() as AddressInfo).port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/import/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auto: true }),
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.ok(body.totals.sessions >= 2);
    assert.ok(body.totals.events > 0);
    assert.equal(typeof body.totals.redactions, 'number');
    assert.equal(relay.store.listWorkspaces().length, 0);
    assert.equal(relay.store.listSessions('').length, 0);
  } finally {
    await relay.close();
  }
});
