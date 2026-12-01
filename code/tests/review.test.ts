import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv } from './helpers.ts';
import { ExtractionService } from '../src/application/extraction-service.ts';
import { ReviewService } from '../src/application/review-service.ts';

test('review: accept creates versions, rollback restores, ignore removes from inbox', () => {
  const env = createEnv();
  try {
    new ExtractionService(env.store).extract(env.workspace.id);
    const review = new ReviewService(env.store);
    const pending = review.inbox(env.workspace.id);
    assert.ok(pending.length >= 2);
    assert.ok(pending.some((candidate) => candidate.status === 'conflict'));
    const first = pending[0];
    const accepted = review.accept(first.id);
    assert.equal(accepted.version.versionNo, 1);
    const acceptedAgain = review.accept(first.id);
    assert.equal(acceptedAgain.version.versionNo, 2);
    assert.equal(review.versions(accepted.item.id).length, 2);
    const diffs = review.versionsWithDiff(accepted.item.id);
    assert.equal(diffs.length, 2);
    assert.match(diffs[0].diff, /\+\S/);
    assert.equal(diffs[1].diff, '');

    const rolled = review.rollback(accepted.item.id, 1);
    assert.equal(rolled.currentVersion, 3);
    assert.equal(review.versions(accepted.item.id).length, 3);
    const item = review.dossier(env.workspace.id).find((entry) => entry.id === accepted.item.id);
    assert.equal(item?.statement, first.statement);
    const version4 = review.accept(first.id);
    assert.equal(version4.version.versionNo, 4);

    const second = review.inbox(env.workspace.id)[0];
    review.ignore(second.id);
    assert.ok(!review.inbox(env.workspace.id).some((entry) => entry.id === second.id));
  } finally {
    env.store.close();
  }
});
