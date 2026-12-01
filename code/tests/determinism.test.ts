import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv } from './helpers.ts';
import { ExtractionService } from '../src/application/extraction-service.ts';

test('extraction is deterministic and idempotent across repeated runs', () => {
  const env = createEnv();
  try {
    const extractor = new ExtractionService(env.store);
    extractor.extract(env.workspace.id);
    const first = env.store
      .listCandidates(env.workspace.id, 'pending')
      .map((candidate) => `${candidate.category}|${candidate.statement}|${candidate.evidenceEventIds.length}`);
    const firstEventCount = env.store.stats(env.workspace.id).events;

    extractor.extract(env.workspace.id);
    const second = env.store
      .listCandidates(env.workspace.id, 'pending')
      .map((candidate) => `${candidate.category}|${candidate.statement}|${candidate.evidenceEventIds.length}`);

    assert.deepEqual(second, first);
    assert.equal(env.store.stats(env.workspace.id).events, firstEventCount);
  } finally {
    env.store.close();
  }
});
