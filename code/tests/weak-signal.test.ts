import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEnv } from './helpers.ts';
import { ExtractionService } from '../src/application/extraction-service.ts';
import { EventStore } from '../src/infrastructure/event-store.ts';
import type { RawEvent } from '../src/domain/types.ts';

function commandEvent(sessionId: string, id: string, command: string): RawEvent {
  return {
    id,
    sessionId,
    type: 'tool_call',
    occurredAt: '2026-01-01T10:00:00.000Z',
    tool: 'Bash',
    input: { command },
    provenance: {
      agent: 'qoder',
      sourcePath: `/tmp/${id}.jsonl`,
      lineNo: 1,
      blockIndex: 0,
      occurredAt: '2026-01-01T10:00:00.000Z',
    },
  };
}

test('weak signal: repeated command across sessions becomes behavior candidate', () => {
  const env = createEnv();
  try {
    const sessionA = env.store.upsertSession(env.workspace.id, {
      agent: 'qoder',
      sessionId: 'weak-a',
      startedAt: '2026-01-01T10:00:00.000Z',
      sourcePath: '/tmp/weak-a.jsonl',
      events: [],
      errors: [],
    });
    const sessionB = env.store.upsertSession(env.workspace.id, {
      agent: 'qoder',
      sessionId: 'weak-b',
      startedAt: '2026-01-02T10:00:00.000Z',
      sourcePath: '/tmp/weak-b.jsonl',
      events: [],
      errors: [],
    });
    env.store.appendEvents([
      commandEvent(sessionA, 'weak-a-1', 'pnpm test'),
      commandEvent(sessionB, 'weak-b-1', 'pnpm test'),
    ]);

    const result = new ExtractionService(env.store).extract(env.workspace.id);
    assert.ok(result.candidates > 0);
    const candidate = env.store
      .listCandidates(env.workspace.id, 'pending')
      .find((item) => item.statement.includes('pnpm test'));
    assert.ok(candidate, 'expected a pnpm test candidate');
    assert.equal(candidate.signal, 'behavior');
    assert.ok(candidate.evidenceEventIds.length >= 2);
    assert.ok(candidate.confidence >= 0.6);
  } finally {
    env.store.close();
  }
});

test('weak signal: sessions with corrections do not become behavior candidates', () => {
  const env = createEnv();
  try {
    const sessionA = env.store.upsertSession(env.workspace.id, {
      agent: 'qoder',
      sessionId: 'corrected-a',
      startedAt: '2026-01-03T10:00:00.000Z',
      sourcePath: '/tmp/corrected-a.jsonl',
      events: [],
      errors: [],
    });
    const sessionB = env.store.upsertSession(env.workspace.id, {
      agent: 'qoder',
      sessionId: 'corrected-b',
      startedAt: '2026-01-04T10:00:00.000Z',
      sourcePath: '/tmp/corrected-b.jsonl',
      events: [],
      errors: [],
    });
    const correction = (sessionId: string, id: string): RawEvent => ({
      id,
      sessionId,
      type: 'prompt',
      occurredAt: '2026-01-04T10:00:00.000Z',
      role: 'user',
      text: '不要用 pnpm test',
      provenance: {
        agent: 'qoder',
        sourcePath: `/tmp/${id}.jsonl`,
        lineNo: 1,
        blockIndex: 0,
        occurredAt: '2026-01-04T10:00:00.000Z',
      },
    });
    env.store.appendEvents([
      commandEvent(sessionA, 'corrected-a-1', 'pnpm test'),
      commandEvent(sessionB, 'corrected-b-1', 'pnpm test'),
      correction(sessionA, 'corrected-a-2'),
      correction(sessionB, 'corrected-b-2'),
    ]);

    new ExtractionService(env.store).extract(env.workspace.id);
    const candidate = env.store
      .listCandidates(env.workspace.id, 'pending')
      .find((item) => item.statement.includes('pnpm test'));
    assert.ok(candidate);
    assert.notEqual(candidate.signal, 'behavior');
  } finally {
    env.store.close();
  }
});

test('negation: "不要用 pnpm，改成 npm" does not create 使用 pnpm', () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-negation-'));
  const store = new EventStore(join(root, 'relay.db'));
  try {
    const workspace = store.upsertWorkspace({ rootPath: root, name: 'negation' });
    const session = store.upsertSession(workspace.id, {
      agent: 'qoder',
      sessionId: 'neg-1',
      startedAt: '2026-01-05T10:00:00.000Z',
      sourcePath: '/tmp/neg-1.jsonl',
      events: [],
      errors: [],
    });
    store.appendEvents([
      {
        id: 'neg-1-1',
        sessionId: session,
        type: 'prompt',
        occurredAt: '2026-01-05T10:00:00.000Z',
        role: 'user',
        text: '不要用 pnpm，改成 npm',
        provenance: {
          agent: 'qoder',
          sourcePath: '/tmp/neg-1.jsonl',
          lineNo: 1,
          blockIndex: 0,
          occurredAt: '2026-01-05T10:00:00.000Z',
        },
      },
    ]);
    new ExtractionService(store).extract(workspace.id);
    const statements = store.listCandidates(workspace.id, 'pending').map((item) => item.statement);
    assert.ok(statements.some((statement) => statement.includes('不要使用 pnpm')));
    assert.ok(statements.some((statement) => statement.includes('使用 npm')));
    assert.ok(!statements.some((statement) => /^使用 pnpm/.test(statement)));
  } finally {
    store.close();
  }
});
