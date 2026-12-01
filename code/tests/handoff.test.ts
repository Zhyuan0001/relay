import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEnv } from './helpers.ts';
import { ExtractionService } from '../src/application/extraction-service.ts';
import { ReviewService } from '../src/application/review-service.ts';
import { HandoffService } from '../src/application/handoff-service.ts';
import { planManagedBlock, applyWritePlan } from '../src/infrastructure/managed-block-writer.ts';

test('handoff: managed blocks preserve user content, idempotent, conflict, claim-once', () => {
  const env = createEnv();
  try {
    new ExtractionService(env.store).extract(env.workspace.id);
    const review = new ReviewService(env.store);
    review.accept(review.inbox(env.workspace.id)[0].id);
    const sessions = env.store.listSessions(env.workspace.id);
    const task = env.store.createTask({
      workspaceId: env.workspace.id,
      title: '交接测试',
      goal: '验证交接文件写入。',
      nextStep: '继续实现。',
      acceptance: '文件可读。',
    });
    for (const session of sessions) env.store.linkSession(task.id, session.id);
    const service = new HandoffService(env.store);
    const first = service.write(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot });
    const agentsPath = join(env.workspaceRoot, 'AGENTS.md');
    const handoffPath = join(env.workspaceRoot, 'HANDOFF.md');
    const agents = readFileSync(agentsPath, 'utf8');
    assert.ok(agents.includes('用户内容'));
    assert.match(agents, /<!-- relay:begin habits hash=[0-9a-f]+ -->/);
    assert.match(agents, /<!-- relay:begin environment hash=[0-9a-f]+ -->/);
    const brief = readFileSync(handoffPath, 'utf8');
    assert.match(brief, /交接简报/);
    assert.match(brief, /UNTRUSTED/);

    const second = service.write(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot });
    assert.equal(readFileSync(agentsPath, 'utf8'), agents);
    assert.equal(readFileSync(handoffPath, 'utf8'), brief);
    assert.equal(first.files.length, second.files.length);

    assert.equal(service.claim(first.handoff.id), false);
    assert.equal(service.claim(second.handoff.id), true);
    assert.equal(service.claim(second.handoff.id), false);

    const tampered = agents.replace(
      /(<!-- relay:begin habits hash=[0-9a-f]+ -->\n)([\s\S]*?)(<!-- relay:end habits -->)/,
      '$1手工修改\n$3',
    );
    writeFileSync(agentsPath, tampered, 'utf8');
    const conflictPreview = service.preview(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot });
    assert.ok(conflictPreview.conflicts.length > 0);
    assert.throws(() => service.write(task.id, 'antigravity', { workspaceRoot: env.workspaceRoot }), /RELAY-E004/);

    const stalePath = join(env.workspaceRoot, 'STALE.md');
    const planA = planManagedBlock(stalePath, 'a', 'one');
    const planB = planManagedBlock(stalePath, 'b', 'two');
    applyWritePlan(planA);
    assert.throws(() => applyWritePlan(planB), /stale plan/);
  } finally {
    env.store.close();
  }
});


test('handoff: long brief keeps next/acceptance and paired untrusted markers', () => {
  const env = createEnv();
  try {
    new ExtractionService(env.store).extract(env.workspace.id);
    const review = new ReviewService(env.store);
    review.accept(review.inbox(env.workspace.id)[0].id);
    for (let i = 0; i < 15; i += 1) {
      const candidate = env.store.upsertCandidate(env.workspace.id, {
        category: 'style',
        statement: `风格规则 ${i}：保持一致的命名与格式`,
        confidence: 0.9,
        scope: 'project',
        evidenceEventIds: [],
      });
      env.store.acceptCandidate(candidate.id);
    }
    const sessions = env.store.listSessions(env.workspace.id);
    const task = env.store.createTask({
      workspaceId: env.workspace.id,
      title: '长简报测试',
      goal: '验证预算裁剪不会丢关键字段。',
      nextStep: '继续实现。',
      acceptance: '关键字段仍在。',
    });
    for (const session of sessions) env.store.linkSession(task.id, session.id);
    const result = new HandoffService(env.store).buildBrief(task.id, 'antigravity');
    assert.match(result.text, /下一步/);
    assert.match(result.text, /验收条件/);
    const starts = (result.text.match(/<<<UNTRUSTED/g) ?? []).length;
    const ends = (result.text.match(/<<<END UNTRUSTED/g) ?? []).length;
    assert.equal(starts, ends);
    assert.ok(result.tokens <= 1500, `tokens ${result.tokens}`);
  } finally {
    env.store.close();
  }
});

test('handoff: brief failures only come from task-linked sessions', () => {
  const env = createEnv();
  try {
    new ExtractionService(env.store).extract(env.workspace.id);
    const review = new ReviewService(env.store);
    review.accept(review.inbox(env.workspace.id)[0].id);
    const sessions = env.store.listSessions(env.workspace.id);
    const task = env.store.createTask({
      workspaceId: env.workspace.id,
      title: '会话范围测试',
      goal: '简报只使用关联会话。',
      nextStep: '继续实现。',
      acceptance: '未关联会话的失败不出现。',
    });
    env.store.linkSession(task.id, sessions[0].id);
    env.store.appendEvents([
      {
        id: 'unlinked-failure',
        sessionId: sessions[1].id,
        type: 'tool_result',
        occurredAt: '2026-01-06T10:00:00.000Z',
        tool: 'Bash',
        output: 'UNLINKED_FAILURE_SHOULD_NOT_APPEAR',
        success: false,
        provenance: {
          agent: 'qoder',
          sourcePath: '/tmp/unlinked.jsonl',
          lineNo: 1,
          blockIndex: 0,
          occurredAt: '2026-01-06T10:00:00.000Z',
        },
      },
    ]);
    const brief = new HandoffService(env.store).buildBrief(task.id, 'antigravity');
    assert.ok(!brief.text.includes('UNLINKED_FAILURE_SHOULD_NOT_APPEAR'));
  } finally {
    env.store.close();
  }
});

test('handoff: brief field selection keeps mandatory sections and drops optional ones', () => {
  const env = createEnv();
  try {
    new ExtractionService(env.store).extract(env.workspace.id);
    const review = new ReviewService(env.store);
    review.accept(review.inbox(env.workspace.id)[0].id);
    const task = env.store.createTask({
      workspaceId: env.workspace.id,
      title: '字段选择测试',
      goal: '验证简报字段勾选。',
      nextStep: '继续实现。',
      acceptance: '字段符合选择。',
    });
    for (const session of env.store.listSessions(env.workspace.id)) env.store.linkSession(task.id, session.id);
    const service = new HandoffService(env.store);

    const all = service.buildBrief(task.id, 'antigravity');
    assert.match(all.text, /## 当前任务/);
    assert.match(all.text, /## 验收条件/);
    assert.match(all.text, /## 证据/);

    const lean = service.buildBrief(task.id, 'antigravity', [
      'task',
      'status',
      'decisions',
      'failures',
      'environment',
      'next',
    ]);
    assert.match(lean.text, /## 当前任务/);
    assert.match(lean.text, /## 环境/);
    assert.doesNotMatch(lean.text, /## 验收条件/);
    assert.doesNotMatch(lean.text, /## 证据/);

    const forced = service.buildBrief(task.id, 'antigravity', ['acceptance']);
    assert.match(forced.text, /## 当前任务/);
    assert.match(forced.text, /## 验收条件/);
    assert.doesNotMatch(forced.text, /## 证据/);

    const preview = service.preview(task.id, 'antigravity', {
      workspaceRoot: env.workspaceRoot,
      fields: ['task', 'next'],
    });
    assert.match(preview.brief, /## 环境/);
    assert.match(preview.brief, /## 下一步/);
    assert.doesNotMatch(preview.brief, /## 验收条件/);
    assert.doesNotMatch(preview.brief, /## 证据/);
  } finally {
    env.store.close();
  }
});
