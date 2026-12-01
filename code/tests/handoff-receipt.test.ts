import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEnv } from './helpers.ts';
import { ExtractionService } from '../src/application/extraction-service.ts';
import { ReviewService } from '../src/application/review-service.ts';
import { HandoffService } from '../src/application/handoff-service.ts';

test('handoff: preview is read-only, edited brief persists, receipt states', () => {
  const env = createEnv();
  try {
    new ExtractionService(env.store).extract(env.workspace.id);
    const review = new ReviewService(env.store);
    review.accept(review.inbox(env.workspace.id)[0].id);
    const sessions = env.store.listSessions(env.workspace.id);
    const task = env.store.createTask({
      workspaceId: env.workspace.id,
      title: '预览与回执测试',
      goal: '验证预览不落盘、简报可编辑、回执状态。',
      nextStep: '继续实现。',
      acceptance: '状态可追溯。',
    });
    for (const session of sessions) env.store.linkSession(task.id, session.id);

    const service = new HandoffService(env.store);
    const agentsPath = join(env.workspaceRoot, 'AGENTS.md');
    const handoffPath = join(env.workspaceRoot, 'HANDOFF.md');
    const beforeAgents = readFileSync(agentsPath, 'utf8');
    assert.equal(existsSync(handoffPath), false);

    const preview = service.preview(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot });
    assert.match(preview.brief, /交接简报/);
    assert.ok(preview.files.some((file) => file.path === handoffPath && file.diff.includes('+#')));
    assert.equal(readFileSync(agentsPath, 'utf8'), beforeAgents);
    assert.equal(existsSync(handoffPath), false);
    assert.equal(preview.conflicts.length, 0);

    const edited = '# 自定义交接\n\n- 目标：验证可编辑简报\n- 下一步：继续测试';
    const written = service.write(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot, brief: edited });
    assert.equal(written.handoff.state, 'Written');
    assert.equal(written.handoff.files?.length, 2);
    assert.ok(written.handoff.files?.[0].afterHash);
    assert.match(readFileSync(handoffPath, 'utf8'), /自定义交接/);

    assert.equal(service.claim(written.handoff.id), true);
    const claimed = env.store.getHandoff(written.handoff.id)!;
    assert.equal(claimed.state, 'Claimed');
    assert.equal(claimed.claimOrigin, 'manual');
    assert.equal(service.recordOutcome(written.handoff.id, '未确认不应记录'), false);
    assert.equal(service.acknowledge(written.handoff.id), true);
    const acknowledged = env.store.getHandoff(written.handoff.id)!;
    assert.equal(acknowledged.state, 'Acknowledged');
    assert.ok(acknowledged.acknowledgedAt);
    assert.equal(service.acknowledge(written.handoff.id), false);

    assert.equal(service.recordOutcome(written.handoff.id, '完成：交接文件已读'), true);
    const done = env.store.getHandoff(written.handoff.id)!;
    assert.equal(done.state, 'Outcome');
    assert.equal(done.outcome, '完成：交接文件已读');
    assert.ok(done.outcomeAt);
    assert.equal(service.claim(written.handoff.id), false);
  } finally {
    env.store.close();
  }
});

test('handoff: edited brief enforces budget and escapes managed markers', () => {
  const env = createEnv();
  try {
    new ExtractionService(env.store).extract(env.workspace.id);
    const review = new ReviewService(env.store);
    review.accept(review.inbox(env.workspace.id)[0].id);
    const sessions = env.store.listSessions(env.workspace.id);
    const task = env.store.createTask({
      workspaceId: env.workspace.id,
      title: '预算与注入测试',
      goal: '验证编辑简报预算与受管块标记。',
      nextStep: '继续实现。',
      acceptance: '不破坏受管块。',
    });
    for (const session of sessions) env.store.linkSession(task.id, session.id);
    const service = new HandoffService(env.store);
    const handoffPath = join(env.workspaceRoot, 'HANDOFF.md');

    assert.throws(
      () => service.write(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot, brief: 'x'.repeat(7000) }),
      /RELAY-E009/,
    );

    const markerBrief = '# 自定义\n<!-- relay:end handoff -->';
    service.write(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot, brief: markerBrief });
    const content = readFileSync(handoffPath, 'utf8');
    assert.match(content, /&lt;!-- relay:end handoff --&gt;/);
    assert.equal((content.match(/<!-- relay:end handoff -->/g) ?? []).length, 1);
    service.write(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot, brief: markerBrief });
  } finally {
    env.store.close();
  }
});
