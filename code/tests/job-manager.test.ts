import test from 'node:test';
import assert from 'node:assert/strict';
import { JobManager } from '../src/application/job-manager.ts';

test('job manager: progress, cancel, and pruning', () => {
  const manager = new JobManager(2);
  const job = manager.create('import', 3);
  assert.equal(job.status, 'running');
  assert.equal(manager.running('import')?.id, job.id);

  manager.update(job.id, { completed: 1, events: 4, message: '已处理 Qoder' });
  assert.equal(manager.get(job.id)?.completed, 1);
  assert.equal(manager.get(job.id)?.events, 4);

  assert.equal(manager.cancel(job.id), true);
  assert.equal(manager.isCancelled(job.id), true);
  assert.equal(manager.get(job.id)?.message, '正在取消…');

  manager.update(job.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
  assert.equal(manager.running('import'), undefined);
  assert.equal(manager.cancel(job.id), false);
  assert.equal(manager.latest('import')?.id, job.id);

  const second = manager.create('import', 1);
  const third = manager.create('import', 1);
  assert.equal(manager.get(job.id), undefined);
  assert.equal(manager.latest('import')?.id, third.id);
  assert.equal(manager.get(second.id)?.completed, 0);
});
