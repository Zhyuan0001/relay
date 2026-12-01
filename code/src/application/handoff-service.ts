import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AgentKind, Handoff, Task } from '../domain/types.ts';
import type { EventStore } from '../infrastructure/event-store.ts';
import {
  applyWritePlan,
  planManagedBlock,
  planManagedBlocks,
  type WritePlan,
} from '../infrastructure/managed-block-writer.ts';
import { sanitizeText, wrapUntrusted } from '../infrastructure/redactor.ts';
import { sha1 } from '../shared/hash.ts';
import { agentLabel, categoryLabel, TASK_STATUS_LABELS } from '../domain/labels.ts';

export interface BriefResult {
  text: string;
  tokens: number;
}

export interface WriteHandoffResult {
  handoff: Handoff;
  brief: string;
  files: WritePlan[];
}

export interface TypedHandoff {
  schemaVersion: 'relay.handoff/v1';
  taskId: string;
  objective: string;
  status: Task['status'];
  decisions: string[];
  failures: string[];
  validation: string;
  risks: string[];
  next: string;
  owner: AgentKind;
  nextOwner: AgentKind;
  sessionPointer?: {
    sessionId: string;
    agent: AgentKind;
    sourcePath: string;
    startedAt: string;
  };
  generatedAt: string;
}

export interface HandoffPreview {
  task: Task;
  targetAgent: AgentKind;
  brief: string;
  tokens: number;
  files: WritePlan[];
  conflicts: Array<{ path: string; block: string }>;
}

const MAX_TOKENS = 1500;
const MAX_CHARS = MAX_TOKENS * 4;
const MAX_LINES = 120;

const BRIEF_FIELDS = ['task', 'status', 'decisions', 'failures', 'environment', 'next', 'acceptance', 'evidence'] as const;
export const BRIEF_FIELD_IDS: readonly string[] = BRIEF_FIELDS;
type BriefField = (typeof BRIEF_FIELDS)[number];
const MANDATORY_BRIEF_FIELDS: BriefField[] = ['task', 'status', 'decisions', 'failures', 'environment', 'next'];

function selectBriefFields(fields?: string[]): Set<BriefField> {
  const selected = new Set<BriefField>(MANDATORY_BRIEF_FIELDS);
  if (!fields) {
    for (const field of BRIEF_FIELDS) selected.add(field);
    return selected;
  }
  for (const field of fields) {
    if ((BRIEF_FIELDS as readonly string[]).includes(field)) selected.add(field as BriefField);
  }
  return selected;
}

function summarize(text: string, max = 140): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export class HandoffService {
  private readonly store: EventStore;

  constructor(store: EventStore) {
    this.store = store;
  }

  buildBrief(taskId: string, targetAgent: AgentKind = 'unknown', fields?: string[]): BriefResult {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    const selected = selectBriefFields(fields);
    const items = this.store.listDossier(task.workspaceId);
    const rules = items.filter((item) => item.category !== 'environment');
    const environment = items.filter((item) => item.category === 'environment');
    const sessionIds = new Set(this.store.listTaskSessionIds(taskId));
    const events = this.store.listEventsForWorkspace(task.workspaceId).filter((event) => sessionIds.has(event.sessionId));
    const failures = events
      .filter((event) => event.type === 'tool_result' && event.success === false)
      .slice(-5)
      .map((event) => {
        const snippet = summarize(event.output ?? '(无输出)');
        return `- ${wrapUntrusted(`tool_result:${event.provenance.lineNo}`, snippet).replace(/\n/g, '\n  ')}`;
      });
    const sessions = this.store.listTaskSessionIds(taskId);
    const safe = (value: string | undefined): string => (value ? sanitizeText(value).text : '');
    const ruleLines = rules.map((item) => `- ${categoryLabel(item.category)}：${item.statement}`);
    const envLines = environment.map((item) => `- ${item.statement}`);
    const sections: Record<string, string[]> = {
      header: [
        `# 交接简报 · ${safe(task.title)}`,
        '',
        `> 目标 agent：${agentLabel(targetAgent)} · 任务更新：${task.updatedAt}`,
        '',
      ],
      task: ['## 当前任务', safe(task.goal) || '（未填写）', ''],
      status: [
        '## 当前状态',
        `${TASK_STATUS_LABELS[task.status]}${task.nextStep ? `；下一步：${safe(task.nextStep)}` : ''}`,
        '',
      ],
      decisions: ['## 已确认决策', ...(ruleLines.length ? ruleLines : ['- （暂无）']), ''],
      failures: ['## 失败尝试（不要重复）', ...(failures.length ? failures : ['- （暂无）']), ''],
      environment: ['## 环境', ...(envLines.length ? envLines : ['- （暂无）']), ''],
      next: ['## 下一步', safe(task.nextStep) || '按验收条件继续', ''],
      acceptance: ['## 验收条件', safe(task.acceptance) || '（未填写）', ''],
      evidence: ['## 证据', `- 关联会话 ${sessions.length} 个；档案 ${items.length} 条；最近失败 ${failures.length} 条`, ''],
    };
    const order = ['header', ...BRIEF_FIELDS.filter((field) => selected.has(field))];
    const render = (): string => `${order.flatMap((key) => sections[key]).join('\n').trimEnd()}\n`;
    const over = (): boolean => render().length > MAX_CHARS || render().split('\n').length > MAX_LINES;

    while (over()) {
      if (ruleLines.length > 6) {
        ruleLines.pop();
        sections.decisions = ['## 已确认决策', ...ruleLines, ''];
      } else if (failures.length > 2) {
        failures.pop();
        sections.failures = ['## 失败尝试（不要重复）', ...failures, ''];
      } else if (ruleLines.length > 3) {
        ruleLines.pop();
        sections.decisions = ['## 已确认决策', ...ruleLines, ''];
      } else if (envLines.length > 1) {
        envLines.pop();
        sections.environment = ['## 环境', ...envLines, ''];
      } else if (failures.length > 1) {
        failures.pop();
        sections.failures = ['## 失败尝试（不要重复）', ...failures, ''];
      } else if (selected.has('evidence') && sections.evidence[1] !== '- （已裁剪，预算 1,500 token）') {
        sections.evidence = ['## 证据', '- （已裁剪，预算 1,500 token）', ''];
      } else {
        sections.decisions = ['## 已确认决策', '- （超出预算，请查看档案）', ''];
        sections.failures = ['## 失败尝试（不要重复）', '- （超出预算，请查看时间线）', ''];
        sections.environment = ['## 环境', '- （超出预算）', ''];
        break;
      }
    }

    const text = render();
    return { text, tokens: Math.ceil(text.length / 4) };
  }

  typed(taskId: string, targetAgent: AgentKind = 'unknown'): TypedHandoff {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    const items = this.store.listDossier(task.workspaceId);
    const rules = items.filter((item) => item.category !== 'environment');
    const sessionIds = new Set(this.store.listTaskSessionIds(taskId));
    const sessions = this.store.listSessions(task.workspaceId).filter((session) => sessionIds.has(session.id));
    const events = this.store.listEventsForWorkspace(task.workspaceId).filter((event) => sessionIds.has(event.sessionId));
    const failures = events
      .filter((event) => event.type === 'tool_result' && event.success === false)
      .slice(-5)
      .map((event) => summarize(event.output ?? '(无输出)'));
    const latest = sessions.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
    const risks: string[] = [];
    if (task.status === 'blocked') risks.push('任务处于阻塞状态，接手前先确认阻塞原因');
    if (failures.length) risks.push(`最近有 ${failures.length} 条失败尝试，避免重复`);
    return {
      schemaVersion: 'relay.handoff/v1',
      taskId,
      objective: sanitizeText(task.goal).text,
      status: task.status,
      decisions: rules.map((item) => sanitizeText(item.statement).text),
      failures: failures.map((failure) => sanitizeText(wrapUntrusted('typed-failure', failure)).text),
      validation: sanitizeText(task.acceptance || '未填写验收条件').text,
      risks,
      next: sanitizeText(task.nextStep || '按验收条件继续').text,
      owner: task.ownerAgent ?? targetAgent,
      nextOwner: targetAgent,
      sessionPointer: latest
        ? {
            sessionId: latest.id,
            agent: latest.agent,
            sourcePath: latest.sourcePath ? basename(latest.sourcePath) : '',
            startedAt: latest.startedAt,
          }
        : undefined,
      generatedAt: new Date().toISOString(),
    };
  }

  private compose(
    taskId: string,
    targetAgent: AgentKind,
    options: { workspaceRoot?: string; brief?: string; fields?: string[] } = {},
  ): { task: Task; root: string; brief: string; plans: WritePlan[] } {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    const workspace = this.store.getWorkspace(task.workspaceId);
    const root = options.workspaceRoot ?? workspace?.rootPath;
    if (!root) throw new Error(`workspace not found for task: ${taskId}`);

    const { text: generated } = this.buildBrief(taskId, targetAgent, options.fields);
    const edited = options.brief?.trim();
    let brief = generated;
    if (edited) {
      if (edited.length > MAX_CHARS || edited.split('\n').length > MAX_LINES) {
        throw new Error('RELAY-E009 brief exceeds budget (1500 tokens / 120 lines)');
      }
      brief = sanitizeText(edited).text.trim();
    }
    const items = this.store.listDossier(task.workspaceId);
    const rules = items.filter((item) => item.category !== 'environment');
    const environment = items.filter((item) => item.category === 'environment');
    const habitsContent = rules.length
      ? rules.map((item) => `- ${categoryLabel(item.category)}：${item.statement}`).join('\n')
      : '- （暂无）';
    const envContent = environment.length
      ? environment.map((item) => `- ${item.statement}`).join('\n')
      : '- （暂无）';
    const pointer = '- 开工前先读 HANDOFF.md（由 Relay 维护）';

    const primaryFile = targetAgent === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md';
    const primaryPath = join(root, primaryFile);
    const handoffPath = join(root, 'HANDOFF.md');
    const plans: WritePlan[] = [
      planManagedBlocks(primaryPath, [
        { block: 'habits', content: habitsContent },
        { block: 'environment', content: envContent },
        { block: 'relay-pointer', content: pointer },
      ]),
      planManagedBlock(handoffPath, 'handoff', brief),
    ];
    return { task, root, brief, plans };
  }

  preview(
    taskId: string,
    targetAgent: AgentKind = 'unknown',
    options: { workspaceRoot?: string; brief?: string; fields?: string[] } = {},
  ): HandoffPreview {
    const { task, brief, plans } = this.compose(taskId, targetAgent, options);
    return {
      task,
      targetAgent,
      brief,
      tokens: Math.ceil(brief.length / 4),
      files: plans,
      conflicts: plans
        .filter((plan) => plan.conflict)
        .map((plan) => ({ path: plan.path, block: plan.block })),
    };
  }

  write(
    taskId: string,
    targetAgent: AgentKind,
    options: { workspaceRoot?: string; backupDir?: string; brief?: string; fields?: string[] } = {},
  ): WriteHandoffResult {
    const { task, root, brief, plans } = this.compose(taskId, targetAgent, options);
    const conflict = plans.find((plan) => plan.conflict);
    if (conflict) {
      throw new Error(`RELAY-E004 managed block conflict: ${conflict.path}#${conflict.block}`);
    }
    mkdirSync(root, { recursive: true });
    for (const plan of plans) applyWritePlan(plan, { backupDir: options.backupDir ?? join(root, '.relay', 'backup') });
    const files = plans.map((plan) => ({
      path: plan.path,
      block: plan.block,
      changed: plan.changed,
      additions: plan.additions,
      deletions: plan.deletions,
      beforeHash: sha1(plan.before),
      afterHash: sha1(plan.after),
    }));
    const handoff = this.store.createHandoff({
      taskId,
      targetAgent,
      sourceAgent: this.store.lastClaimedAgent(taskId) ?? task.ownerAgent ?? this.store.taskSourceAgent(taskId),
      brief,
      files,
      state: 'Written',
    });
    this.store.updateTaskOwner(taskId, targetAgent);
    this.store.audit('system', 'handoff.written', handoff.id, JSON.stringify({ targetAgent, files: plans.map((plan) => plan.path) }));
    return { handoff, brief, files: plans };
  }

  acknowledge(handoffId: string): boolean {
    return this.store.acknowledgeHandoff(handoffId);
  }

  recordOutcome(handoffId: string, outcome: string): boolean {
    const text = sanitizeText(outcome).text.trim();
    if (!text) throw new Error('outcome is required');
    return this.store.recordHandoffOutcome(handoffId, text);
  }

  claim(handoffId: string, origin: 'auto' | 'manual' = 'manual'): boolean {
    const handoff = this.store.getHandoff(handoffId);
    if (!handoff || !this.store.claimHandoff(handoffId, origin)) return false;
    this.store.updateTaskOwner(handoff.taskId, handoff.targetAgent);
    this.store.updateTaskStatus(handoff.taskId, 'in-progress');
    return true;
  }
}
