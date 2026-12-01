import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRelayServer } from '../src/server.ts';

test('HTTP API: demo, inbox, dossier, task, handoff, claim, stats', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-api-'));
  const relay = createRelayServer({ dbPath: join(root, 'relay.db'), demoRoot: root, watch: false });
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
    const meta = await call('/api/meta');
    assert.equal(meta.version, '1.1.1');
    const demo = await call('/api/demo', { method: 'POST' });
    const workspaceId = demo.workspace.id as string;
    assert.ok(workspaceId);
    const redaction = await call('/api/redaction');
    assert.ok(redaction.rules.length >= 10);
    const redacted = await call('/api/redaction/preview', {
      method: 'POST',
      body: JSON.stringify({ text: 'a@b.com sk-abcdefghijklmnop1234' }),
    });
    assert.ok(!redacted.text.includes('a@b.com'));
    const customRedaction = await call('/api/redaction/preview', {
      method: 'POST',
      body: JSON.stringify({ disabledRules: ['email'], customTerms: ['ProjectX'], text: 'a@b.com ProjectX' }),
    });
    assert.ok(customRedaction.text.includes('a@b.com'));
    assert.ok(!customRedaction.text.includes('ProjectX'));
    const watch = await call('/api/watch');
    assert.equal(watch.enabled, false);
    const paused = await call('/api/watch', {
      method: 'POST',
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(paused.paused, true);
    const profile = await call(`/api/project-profile?workspaceId=${workspaceId}`);
    assert.equal(profile.rootPath, demo.workspace.rootPath);
    const inbox = await call(`/api/inbox?workspaceId=${workspaceId}`);
    assert.ok(inbox.length > 0);
    assert.ok(inbox.every((candidate: any) => Array.isArray(candidate.agents)));
    const candidateWithEvidence = inbox.find((candidate: any) => candidate.evidenceEventIds.length > 0);
    assert.ok(candidateWithEvidence);
    const evidence = await call(
      `/api/evidence?workspaceId=${workspaceId}&eventIds=${encodeURIComponent(candidateWithEvidence.evidenceEventIds.join(','))}`,
    );
    assert.ok(evidence.length >= 1);
    assert.ok(evidence[0].provenance);
    await call('/api/review/accept', { method: 'POST', body: JSON.stringify({ candidateId: inbox[0].id }) });
    const dossier = await call(`/api/dossier?workspaceId=${workspaceId}`);
    assert.ok(dossier.length > 0);
    const versions = await call(`/api/dossier/versions?itemId=${encodeURIComponent(dossier[0].id)}`);
    assert.ok(versions.versions.length >= 1);
    assert.match(versions.versions[0].diff, /\+/);
    const rolled = await call('/api/dossier/rollback', {
      method: 'POST',
      body: JSON.stringify({ itemId: dossier[0].id, versionNo: versions.versions[0].versionNo }),
    });
    assert.equal(rolled.item.currentVersion, versions.versions[0].versionNo + 1);
    const manual = await call('/api/dossier/manual', {
      method: 'POST',
      body: JSON.stringify({ workspaceId, category: 'docs', statement: '手动档案：文档统一放 docs/' }),
    });
    assert.equal(manual.item.currentVersion, 1);
    assert.equal(manual.item.statement, '手动档案：文档统一放 docs/');
    const mergeCandidate = (await call(`/api/inbox?workspaceId=${workspaceId}`))[0];
    const merged = await call('/api/review/merge', {
      method: 'POST',
      body: JSON.stringify({ candidateId: mergeCandidate.id, itemId: dossier[0].id }),
    });
    assert.ok(merged.version.versionNo >= 2);
    assert.equal(merged.item.currentVersion, merged.version.versionNo);
    const batchIds = (await call(`/api/inbox?workspaceId=${workspaceId}`)).slice(0, 2).map((item: any) => item.id);
    const batch = await call('/api/review/batch', {
      method: 'POST',
      body: JSON.stringify({ action: 'ignore', candidateIds: batchIds }),
    });
    assert.equal(batch.processed, batchIds.length);
    assert.equal(batch.failed.length, 0);

    const tasks = await call(`/api/tasks?workspaceId=${workspaceId}`);
    const task = tasks[0];
    const index = await call('/api/session-index');
    assert.ok(index.length >= 1);
    const overview = await call(`/api/session-overview?workspaceId=${workspaceId}`);
    assert.ok(overview.total.sessions >= 3);
    assert.ok(overview.agents.some((entry: any) => entry.agent === 'qoder'));
    const launch = await call(`/api/launch-command?workspaceId=${workspaceId}&agent=claude-code`);
    assert.equal(launch.supported, true);
    assert.match(launch.command, /claude/);
    const demoIndex = index.find((entry: any) => entry.workspace.id === workspaceId);
    assert.equal(demoIndex.sessions.length, 3);
    const sessionId = demoIndex.sessions[0].id;
    const sessionEvents = await call(`/api/session-events?sessionId=${encodeURIComponent(sessionId)}`);
    assert.ok(sessionEvents.length > 0);
    const linked = await call('/api/tasks/link', {
      method: 'POST',
      body: JSON.stringify({ taskId: task.id, sessionIds: [sessionId] }),
    });
    assert.equal(linked.linked, 1);
    const context = await call(`/api/task-context?taskId=${task.id}`);
    assert.ok(context.sessions.length >= 1);
    const continuePlan = await call(`/api/task-continue?taskId=${task.id}&agent=claude-code`);
    assert.match(continuePlan.brief, /交接简报/);
    assert.match(continuePlan.command, /claude/);
    const claudeSession = demoIndex.sessions.find((entry: any) => entry.agent === 'claude-code');
    const resume = await call(
      `/api/launch-command?workspaceId=${workspaceId}&agent=claude-code&sessionId=${encodeURIComponent(claudeSession.id)}`,
    );
    assert.equal(resume.resume, true);
    assert.match(resume.command, /--resume/);
    const suggestions = await call(`/api/task-suggestions?workspaceId=${workspaceId}`);
    assert.ok(Array.isArray(suggestions));
    const extra = await call('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({ workspaceId, title: '状态流转', goal: '验证任务板', sessionIds: [sessionId] }),
    });
    assert.equal(extra.sessionCount, 1);
    const review = await call('/api/tasks/status', {
      method: 'POST',
      body: JSON.stringify({ taskId: extra.id, status: 'review' }),
    });
    assert.equal(review.status, 'review');
    const blocked = await call('/api/tasks/status', {
      method: 'POST',
      body: JSON.stringify({ taskId: extra.id, status: 'blocked' }),
    });
    assert.equal(blocked.status, 'blocked');
    const preview = await call('/api/handoff/preview', {
      method: 'POST',
      body: JSON.stringify({ taskId: task.id, targetAgent: 'antigravity' }),
    });
    assert.match(preview.brief, /交接简报/);
    assert.ok(preview.files.length >= 2);
    const typed = await call(`/api/handoff/typed?taskId=${encodeURIComponent(task.id)}&targetAgent=antigravity`);
    assert.equal(typed.schemaVersion, 'relay.handoff/v1');
    assert.equal(typed.owner, 'qoder');
    assert.equal(typed.nextOwner, 'antigravity');
    assert.ok(typed.sessionPointer?.sessionId);
    const leanPreview = await call('/api/handoff/preview', {
      method: 'POST',
      body: JSON.stringify({ taskId: task.id, targetAgent: 'antigravity', fields: ['task', 'next'] }),
    });
    assert.match(leanPreview.brief, /## 当前任务/);
    assert.doesNotMatch(leanPreview.brief, /## 证据/);
    assert.doesNotMatch(leanPreview.brief, /## 验收条件/);
    const handoffExport = await call(
      `/api/handoff/export?taskId=${encodeURIComponent(task.id)}&targetAgent=antigravity&fields=task,next`,
    );
    assert.equal(handoffExport.version, '1.0');
    assert.equal(handoffExport.workspace.rootPath, '<workspace>');
    assert.equal(handoffExport.typed.schemaVersion, 'relay.handoff/v1');
    assert.match(handoffExport.brief, /## 下一步/);
    assert.doesNotMatch(handoffExport.brief, /## 验收条件/);
    assert.doesNotMatch(handoffExport.brief, /## 证据/);
    assert.ok(handoffExport.dossier.length >= 1);
    assert.ok(Array.isArray(handoffExport.candidates));
    const handoff = await call('/api/handoff', {
      method: 'POST',
      body: JSON.stringify({ taskId: task.id, targetAgent: 'antigravity' }),
    });
    assert.match(handoff.brief, /交接简报/);
    assert.ok(handoff.files.length >= 2);
    assert.ok(handoff.handoff.files.length >= 2);
    assert.equal(handoff.handoff.files[0].afterHash.length, 40);
    assert.equal(handoff.handoff.sourceAgent, 'qoder');
    const claimed = await call('/api/handoff/claim', {
      method: 'POST',
      body: JSON.stringify({ handoffId: handoff.handoff.id }),
    });
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.handoff.claimOrigin, 'manual');
    const acknowledged = await call('/api/handoff/ack', {
      method: 'POST',
      body: JSON.stringify({ handoffId: handoff.handoff.id }),
    });
    assert.equal(acknowledged.acknowledged, true);
    assert.equal(acknowledged.handoff.state, 'Acknowledged');
    const outcome = await call('/api/handoff/outcome', {
      method: 'POST',
      body: JSON.stringify({ handoffId: handoff.handoff.id, outcome: '完成：演示通过' }),
    });
    assert.equal(outcome.recorded, true);
    assert.equal(outcome.handoff.state, 'Outcome');
    const handoffExportAfterWrite = await call(`/api/handoff/export?taskId=${encodeURIComponent(task.id)}`);
    assert.equal(handoffExportAfterWrite.handoffs.length, 1);
    assert.ok(handoffExportAfterWrite.handoffs[0].files.every((file: any) => !file.path.startsWith('/')));
    const workspaceFiles = await call(`/api/workspace-files?workspaceId=${workspaceId}`);
    assert.ok(workspaceFiles.find((file: any) => file.name === 'AGENTS.md' && file.exists && file.blocks.length > 0));
    assert.ok(workspaceFiles.find((file: any) => file.name === 'HANDOFF.md' && file.exists));
    const afterClaim = (await call(`/api/tasks?workspaceId=${workspaceId}`)).find(
      (item: any) => item.id === task.id,
    );
    assert.equal(afterClaim.status, 'in-progress');
    assert.equal(afterClaim.ownerAgent, 'antigravity');

    const stats = await call(`/api/stats?workspaceId=${workspaceId}`);
    assert.equal(stats.sessions, 3);
    const stats7 = await call(`/api/stats?workspaceId=${workspaceId}&days=7`);
    assert.equal(stats7.days, 7);
    assert.ok(stats7.sessions <= stats.sessions);
    const statsAll = await call(`/api/stats?workspaceId=${workspaceId}&days=all`);
    assert.equal(statsAll.days, 'all');
    assert.equal(statsAll.sessions, stats.sessions);
    const globalOverview = await call('/api/overview');
    assert.ok(globalOverview.totals.workspaces >= 1);
    assert.ok(globalOverview.recent.length >= 1);
    const agents = await call('/api/agents');
    assert.ok(agents.catalog.length >= 10);
    assert.ok(agents.usage.some((entry: any) => entry.agent === 'qoder' && entry.sessions >= 1));
    const audit = await call(`/api/audit?workspaceId=${workspaceId}`);
    assert.ok(audit.some((entry: any) => entry.action === 'candidate.accepted'));
    assert.ok(audit.some((entry: any) => entry.action === 'dossier.manual'));
    assert.ok(audit.some((entry: any) => entry.action === 'handoff.written'));

    const search = await call(`/api/search?workspaceId=${workspaceId}&q=${encodeURIComponent('pnpm')}`);
    assert.ok(search.events.length > 0 || search.candidates.length > 0);
    const catalog = await call('/api/catalog');
    assert.ok(catalog.some((agent: any) => agent.id === 'qoder'));
    const html = await fetch(`${base}/`).then((response) => response.text());
    assert.match(html, /接力/);

    const dataInfo = await call('/api/data-info');
    assert.ok(dataInfo.dbPath);
    const exported = await call(`/api/export?workspaceId=${workspaceId}`);
    assert.equal(exported.workspace.rootPath, '<workspace>');
    assert.ok(exported.dossier.length > 0);
    const exportedText = JSON.stringify(exported);
    assert.ok(!exportedText.includes('sk-'));
    assert.ok(!exportedText.includes('@example.com'));
    const deleted = await call('/api/workspaces/delete', {
      method: 'POST',
      body: JSON.stringify({ workspaceId, confirm: true }),
    });
    assert.equal(deleted.deleted, true);
    const workspaces = await call('/api/workspaces');
    assert.ok(!workspaces.some((entry: any) => entry.id === workspaceId));
    const emptyDossier = await call(`/api/dossier?workspaceId=${workspaceId}`);
    assert.equal(emptyDossier.length, 0);
  } finally {
    await relay.close();
  }
});
