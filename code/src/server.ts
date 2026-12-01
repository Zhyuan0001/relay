import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, watch as watchFs, writeFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventStore } from './infrastructure/event-store.ts';
import { QoderAdapter, ClaudeFixtureAdapter, ClaudeCodeAdapter } from './infrastructure/adapters/qoder.ts';
import { CodexAdapter } from './infrastructure/adapters/codex.ts';
import { RooCodeAdapter, ClineAdapter } from './infrastructure/adapters/roo.ts';
import { GeminiAdapter } from './infrastructure/adapters/gemini.ts';
import { DeepSeekHarnessAdapter } from './infrastructure/adapters/deepseek-harness.ts';
import { AiderAdapter } from './infrastructure/adapters/aider.ts';
import { catalog, autoSources, type AutoSource } from './infrastructure/adapters/registry.ts';
import { AntigravitySummaryAdapter } from './infrastructure/adapters/antigravity.ts';
import { IngestService } from './application/ingest-service.ts';
import { ExtractionService } from './application/extraction-service.ts';
import { ProjectionService, summarizeProjection } from './application/projection-service.ts';
import { ReviewService } from './application/review-service.ts';
import { BRIEF_FIELD_IDS, HandoffService } from './application/handoff-service.ts';
import { TaskSuggestionService } from './application/task-suggestion-service.ts';
import { ProjectProfileService } from './application/project-profile-service.ts';
import { WorkspaceFilesService } from './application/workspace-files-service.ts';
import { JobManager, type JobState } from './application/job-manager.ts';
import {
  getRedactionConfig,
  normalizeRedactionConfig,
  redactionRules,
  sanitizeJson,
  sanitizeTextWithConfig,
  setRedactionConfig,
} from './infrastructure/redactor.ts';
import { CATEGORY_LABELS } from './domain/labels.ts';
import type { AgentKind, Task } from './domain/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesRoot = resolve(here, '../fixtures');

export interface RelayServerOptions {
  dbPath: string;
  uiRoot?: string;
  demoRoot?: string;
  fixturesRoot?: string;
  watch?: boolean;
  autoSources?: () => AutoSource[];
  importJobHooks?: { beforeSource?: (source: AutoSource, index: number) => Promise<void> };
}

export interface RelayServer {
  server: Server;
  store: EventStore;
  close: () => Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error('request body too large');
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function expandHome(input: string): string {
  return input.startsWith('~/') ? join(process.env.HOME ?? '', input.slice(2)) : input;
}

function shellQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

const LAUNCH_COMMANDS: Partial<Record<AgentKind, string>> = {
  'claude-code': 'claude',
  codex: 'codex',
  qoder: 'qoder .',
  antigravity: 'antigravity .',
  opencode: 'opencode',
  gemini: 'gemini',
  aider: 'aider',
  cursor: 'cursor .',
};

function launchCommandFor(
  agent: AgentKind,
  cwd: string,
  nativeId?: string,
): { command: string; supported: boolean; note: string; resume: boolean } {
  const quoted = shellQuote(cwd);
  if (agent === 'claude-code' && nativeId) {
    return {
      command: `cd ${quoted} && claude --resume ${shellQuote(nativeId)}`,
      supported: true,
      note: '恢复到该会话（best effort）',
      resume: true,
    };
  }
  const command = LAUNCH_COMMANDS[agent];
  if (!command) {
    return { command: `cd ${quoted}`, supported: false, note: '该 agent 无已知 CLI；已复制工作区路径', resume: false };
  }
  return { command: `cd ${quoted} && ${command}`, supported: true, note: '在终端执行；Relay 不自动启动 agent', resume: false };
}

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('RELAY-E004')) return 409;
  if (message.includes('not found')) return 404;
  return 400;
}

export function createRelayServer(options: RelayServerOptions): RelayServer {
  mkdirSync(dirname(options.dbPath), { recursive: true });
  const store = new EventStore(options.dbPath);
  const uiRoot = options.uiRoot ?? resolve(here, 'ui');
  const demoRoot = options.demoRoot ?? join(tmpdir(), 'relay-demos');
  const fixtureBase = options.fixturesRoot ?? fixturesRoot;
  mkdirSync(demoRoot, { recursive: true });
  const review = new ReviewService(store);
  const handoffService = new HandoffService(store);
  const taskSuggestionService = new TaskSuggestionService(store);
  const projectionService = new ProjectionService(store);
  const profileService = new ProjectProfileService();
  const workspaceFilesService = new WorkspaceFilesService();
  const importJobs = new JobManager();
  const sourceProvider = options.autoSources ?? autoSources;
  const watchEnabled = options.watch ?? process.env.RELAY_WATCH !== '0';
  let watchPaused = false;
  try {
    const savedRedaction = store.getSetting('redaction');
    setRedactionConfig(savedRedaction ? JSON.parse(savedRedaction) : {});
  } catch {
    setRedactionConfig();
  }
  const watchers: FSWatcher[] = [];
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let autoRunning = false;

  const claimImported = (
    imported: Array<{ sessionId: string; agent: AgentKind; workspaceId: string; startedAt: string }>,
  ) => {
    const claimed: Array<{ handoffId: string; workspaceId: string; agent: AgentKind }> = [];
    const seen = new Set<string>();
    for (const ref of imported) {
      const key = `${ref.workspaceId}:${ref.agent}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const handoff = store.findOpenHandoff(ref.workspaceId, ref.agent);
      if (!handoff) continue;
      if (handoff.writtenAt && Date.parse(ref.startedAt) < Date.parse(handoff.writtenAt)) continue;
      if (handoffService.claim(handoff.id, 'auto')) {
        claimed.push({ handoffId: handoff.id, workspaceId: ref.workspaceId, agent: ref.agent });
      }
    }
    return claimed;
  };

  const autoImportAll = async (fallbackWorkspaceId?: string) => {
    const ingest = new IngestService(store);
    const imported: Array<{ sessionId: string; agent: AgentKind; workspaceId: string; startedAt: string }> = [];
    const toExtract = new Set<string>();
    const results: Array<{ id: string; name: string; result: Awaited<ReturnType<IngestService['importAuto']>> }> = [];
    for (const source of sourceProvider()) {
      const result = await ingest.importAuto(source, fallbackWorkspaceId);
      imported.push(...result.imported);
      for (const group of result.affected) {
        if (group.events > 0) toExtract.add(group.workspaceId);
      }
      results.push({ id: source.id, name: source.name, result });
    }
    const extracted = [...toExtract].map((workspaceId) => ({
      workspaceId,
      result: new ExtractionService(store).extract(workspaceId),
    }));
    return { results, extracted, claimed: claimImported(imported) };
  };

  const startImportJob = (fallbackWorkspaceId?: string): JobState => {
    const running = importJobs.running('import');
    if (running) return running;
    const sources = sourceProvider();
    const job = importJobs.create('import', sources.length);
    setImmediate(async () => {
      const ingest = new IngestService(store);
      const imported: Array<{ sessionId: string; agent: AgentKind; workspaceId: string; startedAt: string }> = [];
      const toExtract = new Set<string>();
      const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
      const finish = (status: 'cancelled' | 'error', message: string) =>
        importJobs.update(job.id, { status, message, finishedAt: new Date().toISOString() });
      const settle = () => {
        for (const workspaceId of toExtract) new ExtractionService(store).extract(workspaceId);
        return claimImported(imported);
      };
      const finishPartial = (prefix: string, status: 'cancelled' | 'error' = 'cancelled') => {
        try {
          const claimed = settle();
          finish(status, `${prefix}；已保留已导入部分并补齐提取/认领${claimed.length ? `（${claimed.length}）` : ''}`);
        } catch (error) {
          finish('error', `${prefix}；补齐提取失败：${error instanceof Error ? error.message : String(error)}`);
        }
      };
      try {
        for (const [index, source] of sources.entries()) {
          await options.importJobHooks?.beforeSource?.(source, index);
          await yieldToLoop();
          if (importJobs.isCancelled(job.id)) {
            finishPartial('已取消');
            return;
          }
          const result = await ingest.importAuto(source, fallbackWorkspaceId, {
            shouldCancel: () => importJobs.isCancelled(job.id),
            onProgress: ({ processed, total }) => {
              const current = importJobs.get(job.id);
              if (!current) return;
              importJobs.update(job.id, { message: `${source.name}：${processed}/${total} 个文件` });
            },
          });
          imported.push(...result.imported);
          for (const group of result.affected) {
            if (group.events > 0) toExtract.add(group.workspaceId);
          }
          const current = importJobs.get(job.id);
          if (!current) return;
          if (result.cancelled) {
            importJobs.update(job.id, { events: current.events + result.events });
            finishPartial('已取消');
            return;
          }
          importJobs.update(job.id, {
            completed: current.completed + 1,
            events: current.events + result.events,
            message: `已处理 ${source.name}`,
          });
        }
        await yieldToLoop();
        if (importJobs.isCancelled(job.id)) {
          finishPartial('已取消');
          return;
        }
        importJobs.update(job.id, { message: '正在提取候选…' });
        for (const workspaceId of toExtract) {
          await yieldToLoop();
          if (importJobs.isCancelled(job.id)) {
            finishPartial('已取消');
            return;
          }
          new ExtractionService(store).extract(workspaceId);
        }
        const claimed = claimImported(imported);
        const current = importJobs.get(job.id);
        if (!current) return;
        importJobs.update(job.id, {
          status: 'done',
          finishedAt: new Date().toISOString(),
          message: `完成：${current.events} 个事件${claimed.length ? `，自动认领 ${claimed.length}` : ''}`,
        });
      } catch (error) {
        try {
          settle();
        } catch {
          // preserve the original import error
        }
        finish('error', error instanceof Error ? error.message : String(error));
      }
    });
    return job;
  };

  const scheduleAutoImport = (): void => {
    if (!watchEnabled || watchPaused) return;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(async () => {
      if (!watchEnabled || watchPaused) return;
      if (autoRunning) return;
      autoRunning = true;
      try {
        const result = await autoImportAll();
        const added = result.results.reduce((sum, item) => sum + item.result.events, 0);
        if (added > 0) console.log(`[relay-watch] imported ${added} events, extracted ${result.extracted.length} workspaces, claimed ${result.claimed.length}`);
      } catch (error) {
        console.error('[relay-watch]', error);
      } finally {
        autoRunning = false;
      }
    }, 2500);
  };

  if (watchEnabled) {
    for (const source of sourceProvider()) {
      for (const root of source.roots) {
        try {
          watchers.push(watchFs(root, { recursive: true }, scheduleAutoImport));
        } catch {
          // root disappeared or recursive watch unsupported
        }
      }
    }
  }

  const seedDemo = (): Record<string, unknown> => {
    const root = mkdtempSync(join(demoRoot, 'relay-demo-'));
    const qoderRoot = join(root, 'qoder');
    const claudeRoot = join(root, 'claude');
    cpSync(join(fixtureBase, 'qoder'), qoderRoot, { recursive: true });
    cpSync(join(fixtureBase, 'claude'), claudeRoot, { recursive: true });
    const workspaceRoot = join(root, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, 'AGENTS.md'), '# 用户原有内容\n\n这段由用户维护，Relay 不应覆盖。\n', 'utf8');
    const ingest = new IngestService(store);
    const workspace = ingest.register(workspaceRoot, `relay-demo-${Date.now()}`);
    ingest.import(workspace.id, [new QoderAdapter()], [qoderRoot]);
    ingest.import(workspace.id, [new ClaudeFixtureAdapter()], [claudeRoot]);
    const extraction = new ExtractionService(store).extract(workspace.id);
    const sessions = store.listSessions(workspace.id);
    const task = store.createTask({
      workspaceId: workspace.id,
      title: '期末项目需求与设计文档',
      goal: '按课程模板完成接力 Relay 需求与设计 v1.0，并准备交接给下一个 agent。',
      nextStep: '按设计实现 P0 主链路：导入 → 提取 → 审核 → 交接。',
      acceptance: '文档与原型通过评审，交接文件可被目标 agent 读取。',
      ownerAgent: 'qoder',
    });
    for (const session of sessions) store.linkSession(task.id, session.id);
    return { workspace, task, extraction, stats: store.stats(workspace.id) };
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      const host = req.headers.host ?? '';
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) {
        res.writeHead(403).end('forbidden host');
        return;
      }
      const origin = req.headers.origin;
      if (origin) {
        try {
          const parsed = new URL(origin);
          if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
            res.writeHead(403).end('forbidden origin');
            return;
          }
        } catch {
          res.writeHead(403).end('forbidden origin');
          return;
        }
      }

      if (!pathname.startsWith('/api/')) {
        const relative = pathname === '/' ? '/index.html' : pathname;
        const filePath = resolve(join(uiRoot, relative));
        if (filePath !== uiRoot && !filePath.startsWith(uiRoot + sep)) {
          res.writeHead(403).end('forbidden');
          return;
        }
        if (!existsSync(filePath) || !statSync(filePath).isFile()) {
          res.writeHead(404).end('not found');
          return;
        }
        res.writeHead(200, {
          'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
          'cache-control': 'no-store',
        });
        res.end(readFileSync(filePath));
        return;
      }

      if (method === 'GET' && pathname === '/api/meta') {
        sendJson(res, 200, {
          name: 'relay',
          version: '1.1.1',
          agents: ['qoder', 'claude-code', 'antigravity'],
          watching: watchEnabled,
        });
        return;
      }
      if (method === 'GET' && pathname === '/api/catalog') {
        sendJson(res, 200, catalog());
        return;
      }
      if (method === 'GET' && pathname === '/api/discover') {
        sendJson(res, 200, catalog().filter((entry) => entry.installed || entry.sources > 0));
        return;
      }
      if (method === 'POST' && pathname === '/api/demo') {
        sendJson(res, 201, seedDemo());
        return;
      }
      if (method === 'GET' && pathname === '/api/workspaces') {
        sendJson(res, 200, store.listWorkspaces());
        return;
      }
      if (method === 'GET' && pathname === '/api/data-info') {
        sendJson(res, 200, {
          dbPath: options.dbPath,
          dataDir: dirname(options.dbPath),
          backupHint: '<workspace>/.relay/backup',
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/workspaces/delete') {
        const body = await readJson(req);
        if (body.confirm !== true) throw new Error('confirm required');
        const workspaceId = String(body.workspaceId ?? '');
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        sendJson(res, 200, store.deleteWorkspaceData(workspaceId));
        return;
      }
      if (method === 'GET' && pathname === '/api/export') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        const workspace = store.getWorkspace(workspaceId);
        if (!workspace) throw new Error('workspace not found');
        const tasks = store.listTasks(workspaceId);
        const taskIds = new Set(tasks.map((task) => task.id));
        const payload = sanitizeJson({
          version: '1.0',
          exportedAt: new Date().toISOString(),
          workspace: { name: workspace.name, gitRemote: workspace.gitRemote, rootPath: '<workspace>' },
          dossier: store.listDossier(workspaceId).map((item) => ({ ...item, versions: review.versions(item.id) })),
          candidates: store.listAllCandidates(workspaceId),
          tasks,
          handoffs: store.listHandoffs().filter((handoff) => taskIds.has(handoff.taskId)),
          sessions: store.listSessions(workspaceId),
        }).value;
        sendJson(res, 200, payload);
        return;
      }
      if (method === 'GET' && pathname === '/api/project-profile') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        const workspace = store.getWorkspace(workspaceId);
        if (!workspace) throw new Error('workspace not found');
        sendJson(res, 200, profileService.scan(workspace.rootPath, workspace.gitRemote));
        return;
      }
      if (method === 'GET' && pathname === '/api/workspace-files') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        const workspace = store.getWorkspace(workspaceId);
        if (!workspace) throw new Error('workspace not found');
        sendJson(res, 200, workspaceFilesService.scan(workspace.rootPath));
        return;
      }
      if (method === 'POST' && pathname === '/api/workspaces') {
        const body = await readJson(req);
        const rootPath = String(body.rootPath ?? '').trim();
        if (!rootPath) throw new Error('rootPath is required');
        const workspace = new IngestService(store).register(resolve(expandHome(rootPath)), body.name ? String(body.name) : undefined);
        sendJson(res, 201, workspace);
        return;
      }
      if (method === 'POST' && pathname === '/api/import') {
        const body = await readJson(req);
        const workspaceId = String(body.workspaceId ?? '');
        const ingest = new IngestService(store);
        if (body.auto) {
          sendJson(res, 200, await autoImportAll(workspaceId || undefined));
          return;
        }
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        const results: unknown[] = [];
        if (body.qoderRoot) results.push({ id: 'qoder', result: ingest.import(workspaceId, [new QoderAdapter()], [resolve(expandHome(String(body.qoderRoot)))]) });
        if (body.claudeRoot) results.push({ id: 'claude-code', result: ingest.import(workspaceId, [new ClaudeCodeAdapter()], [resolve(expandHome(String(body.claudeRoot)))]) });
        if (body.codexRoot) results.push({ id: 'codex', result: ingest.import(workspaceId, [new CodexAdapter()], [resolve(expandHome(String(body.codexRoot)))]) });
        if (body.rooRoot) results.push({ id: 'roo-code', result: ingest.import(workspaceId, [new RooCodeAdapter()], [resolve(expandHome(String(body.rooRoot)))]) });
        if (body.geminiRoot) results.push({ id: 'gemini', result: ingest.import(workspaceId, [new GeminiAdapter()], [resolve(expandHome(String(body.geminiRoot)))]) });
        if (body.dshRoot) results.push({ id: 'deepseek-harness', result: ingest.import(workspaceId, [new DeepSeekHarnessAdapter()], [resolve(expandHome(String(body.dshRoot)))]) });
        if (body.clineRoot) results.push({ id: 'cline', result: ingest.import(workspaceId, [new ClineAdapter()], [resolve(expandHome(String(body.clineRoot)))]) });
        if (body.aiderRoot) results.push({ id: 'aider', result: ingest.import(workspaceId, [new AiderAdapter()], [resolve(expandHome(String(body.aiderRoot)))]) });
        if (body.antigravityRoot) results.push({ id: 'antigravity', result: ingest.import(workspaceId, [new AntigravitySummaryAdapter()], [resolve(expandHome(String(body.antigravityRoot)))]) });
        const imported = results.flatMap((item) => (item as { result: { imported?: Array<{ sessionId: string; agent: AgentKind; workspaceId: string; startedAt: string }> } }).result.imported ?? []);
        sendJson(res, 200, { results, claimed: claimImported(imported) });
        return;
      }
      if (method === 'GET' && pathname === '/api/redaction') {
        sendJson(res, 200, { rules: redactionRules(), config: getRedactionConfig() });
        return;
      }
      if (method === 'POST' && pathname === '/api/redaction') {
        const body = await readJson(req);
        const config = normalizeRedactionConfig({
          disabledRules: Array.isArray(body.disabledRules) ? body.disabledRules.map(String) : [],
          customTerms: Array.isArray(body.customTerms) ? body.customTerms.map(String) : [],
        });
        store.setSetting('redaction', JSON.stringify(config));
        setRedactionConfig(config);
        sendJson(res, 200, { rules: redactionRules(), config });
        return;
      }
      if (method === 'POST' && pathname === '/api/redaction/preview') {
        const body = await readJson(req);
        const hasConfig = Array.isArray(body.disabledRules) || Array.isArray(body.customTerms);
        const config = hasConfig
          ? normalizeRedactionConfig({
              disabledRules: Array.isArray(body.disabledRules) ? body.disabledRules.map(String) : [],
              customTerms: Array.isArray(body.customTerms) ? body.customTerms.map(String) : [],
            })
          : getRedactionConfig();
        sendJson(res, 200, sanitizeTextWithConfig(String(body.text ?? ''), config));
        return;
      }
      if (method === 'GET' && pathname === '/api/watch') {
        sendJson(res, 200, { enabled: watchEnabled, paused: watchPaused, watching: watchEnabled && !watchPaused });
        return;
      }
      if (method === 'POST' && pathname === '/api/watch') {
        const body = await readJson(req);
        watchPaused = Boolean(body.paused);
        if (watchPaused && autoTimer) {
          clearTimeout(autoTimer);
          autoTimer = undefined;
        }
        if (!watchPaused) scheduleAutoImport();
        sendJson(res, 200, { enabled: watchEnabled, paused: watchPaused, watching: watchEnabled && !watchPaused });
        return;
      }
      if (method === 'POST' && pathname === '/api/import/preview') {
        const body = await readJson(req);
        if (!body.auto) throw new Error('only auto import preview is supported');
        const fallback = body.workspaceId ? String(body.workspaceId) : undefined;
        const results = [] as Array<{ id: string; name: string; preview: Awaited<ReturnType<IngestService['previewAuto']>> }>;
        for (const source of sourceProvider()) {
          results.push({ id: source.id, name: source.name, preview: await new IngestService(store).previewAuto(source, fallback) });
        }
        const totals = results.reduce(
          (sum, item) => ({
            sources: sum.sources + item.preview.sources,
            sessions: sum.sessions + item.preview.sessions,
            events: sum.events + item.preview.events,
            errors: sum.errors + item.preview.errors,
            skipped: sum.skipped + item.preview.skipped,
            redactions: sum.redactions + item.preview.redactions,
          }),
          { sources: 0, sessions: 0, events: 0, errors: 0, skipped: 0, redactions: 0 },
        );
        sendJson(res, 200, { results, totals });
        return;
      }
      if (method === 'POST' && pathname === '/api/import/jobs') {
        const body = await readJson(req);
        if (!body.auto) throw new Error('only auto import jobs are supported');
        const job = startImportJob(body.workspaceId ? String(body.workspaceId) : undefined);
        sendJson(res, 202, job);
        return;
      }
      if (method === 'GET' && pathname === '/api/import/job') {
        const jobId = url.searchParams.get('jobId') ?? '';
        const job = jobId ? importJobs.get(jobId) : importJobs.latest('import');
        if (!job) throw new Error('import job not found');
        sendJson(res, 200, job);
        return;
      }
      if (method === 'POST' && pathname === '/api/import/job/cancel') {
        const body = await readJson(req);
        const jobId = String(body.jobId ?? '');
        const target = jobId ? importJobs.get(jobId) : importJobs.latest('import');
        const cancelled = target ? importJobs.cancel(target.id) : false;
        sendJson(res, 200, { cancelled, job: target ? importJobs.get(target.id) ?? null : null });
        return;
      }
      if (method === 'POST' && pathname === '/api/extract') {
        const body = await readJson(req);
        const workspaceId = String(body.workspaceId ?? '');
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        sendJson(res, 200, new ExtractionService(store).extract(workspaceId));
        return;
      }
      if (method === 'GET' && pathname === '/api/inbox') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        sendJson(res, 200, review.inbox(workspaceId));
        return;
      }
      if (method === 'POST' && pathname === '/api/review/accept') {
        const body = await readJson(req);
        const result = review.accept(String(body.candidateId ?? ''), body.editedStatement ? String(body.editedStatement) : undefined);
        sendJson(res, 200, result);
        return;
      }
      if (method === 'POST' && pathname === '/api/review/ignore') {
        const body = await readJson(req);
        review.ignore(String(body.candidateId ?? ''));
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && pathname === '/api/review/batch') {
        const body = await readJson(req);
        const action = String(body.action ?? '');
        if (action !== 'accept' && action !== 'ignore') throw new Error('action must be accept or ignore');
        const candidateIds = Array.isArray(body.candidateIds)
          ? body.candidateIds.map(String).filter(Boolean)
          : [];
        if (!candidateIds.length) throw new Error('candidateIds is required');
        sendJson(res, 200, review.batch(candidateIds, action));
        return;
      }
      if (method === 'POST' && pathname === '/api/review/merge') {
        const body = await readJson(req);
        const candidateId = String(body.candidateId ?? '');
        const itemId = String(body.itemId ?? '');
        if (!candidateId || !itemId) throw new Error('candidateId and itemId are required');
        sendJson(res, 200, review.merge(candidateId, itemId));
        return;
      }
      if (method === 'GET' && pathname === '/api/dossier') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        sendJson(res, 200, review.dossier(workspaceId));
        return;
      }
      if (method === 'GET' && pathname === '/api/dossier/versions') {
        const itemId = url.searchParams.get('itemId') ?? '';
        const item = store.getDossierItem(itemId);
        if (!item) throw new Error('dossier item not found');
        sendJson(res, 200, { item, versions: review.versionsWithDiff(itemId) });
        return;
      }
      if (method === 'POST' && pathname === '/api/dossier/rollback') {
        const body = await readJson(req);
        const itemId = String(body.itemId ?? '');
        const versionNo = Number(body.versionNo ?? 0);
        if (!store.getDossierItem(itemId)) throw new Error('dossier item not found');
        if (!Number.isInteger(versionNo) || versionNo < 1) throw new Error('versionNo is required');
        const item = review.rollback(itemId, versionNo);
        sendJson(res, 200, { item, versions: review.versionsWithDiff(itemId) });
        return;
      }
      if (method === 'POST' && pathname === '/api/dossier/manual') {
        const body = await readJson(req);
        const workspaceId = String(body.workspaceId ?? '');
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        const category = String(body.category ?? 'style');
        if (!Object.hasOwn(CATEGORY_LABELS, category)) throw new Error('invalid category');
        const statement = String(body.statement ?? '');
        const scope = body.scope === 'global' ? 'global' : 'project';
        sendJson(res, 201, review.manual(workspaceId, category as keyof typeof CATEGORY_LABELS, statement, scope));
        return;
      }
      if (method === 'GET' && pathname === '/api/session-index') {
        sendJson(res, 200, store.sessionIndex());
        return;
      }
      if (method === 'GET' && pathname === '/api/session-events') {
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 2000), 5000);
        sendJson(res, 200, store.listSessionEvents(sessionId, limit));
        return;
      }
      if (method === 'GET' && pathname === '/api/evidence') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        const ids = (url.searchParams.get('eventIds') ?? '').split(',').filter(Boolean);
        sendJson(res, 200, store.getEventsByIds(ids, workspaceId));
        return;
      }
      if (method === 'GET' && pathname === '/api/audit') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        sendJson(res, 200, store.auditForWorkspace(workspaceId));
        return;
      }
      if (method === 'GET' && pathname === '/api/sessions') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        sendJson(res, 200, store.listSessions(workspaceId));
        return;
      }
      if (method === 'GET' && pathname === '/api/session-overview') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        const rows = store.sessionOverview(workspaceId);
        const agents = new Map<
          AgentKind,
          {
            agent: AgentKind;
            sessions: number;
            events: number;
            bytes: number;
            sources: Array<{ path: string; bytes: number; sessions: number; events: number }>;
          }
        >();
        const seenSources = new Set<string>();
        let totalBytes = 0;
        for (const row of rows) {
          const entry = agents.get(row.agent) ?? { agent: row.agent, sessions: 0, events: 0, bytes: 0, sources: [] };
          entry.sessions += row.sessions;
          entry.events += row.events;
          if (row.sourcePath && !seenSources.has(row.sourcePath)) {
            seenSources.add(row.sourcePath);
            let bytes = 0;
            try {
              bytes = statSync(row.sourcePath).size;
            } catch {
              bytes = 0;
            }
            entry.bytes += bytes;
            totalBytes += bytes;
            entry.sources.push({ path: row.sourcePath, bytes, sessions: row.sessions, events: row.events });
          }
          agents.set(row.agent, entry);
        }
        sendJson(res, 200, {
          agents: [...agents.values()],
          total: {
            sessions: rows.reduce((sum, row) => sum + row.sessions, 0),
            events: rows.reduce((sum, row) => sum + row.events, 0),
            bytes: totalBytes,
          },
        });
        return;
      }
      if (method === 'GET' && pathname === '/api/launch-command') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        const agent = (url.searchParams.get('agent') ?? 'unknown') as AgentKind;
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const workspace = store.getWorkspace(workspaceId);
        if (!workspace) throw new Error('workspace not found');
        const nativeId = sessionId ? sessionId.split(':').slice(2).join(':') : undefined;
        sendJson(res, 200, {
          agent,
          cwd: workspace.rootPath,
          ...launchCommandFor(agent, workspace.rootPath, nativeId),
        });
        return;
      }
      if (method === 'GET' && pathname === '/api/events') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 200), 1000);
        sendJson(res, 200, store.listEventsForWorkspace(workspaceId).slice(-limit).reverse());
        return;
      }
      if (method === 'GET' && pathname === '/api/projections') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        sendJson(res, 200, { plans: projectionService.plan(workspaceId).map(summarizeProjection) });
        return;
      }
      if (method === 'POST' && pathname === '/api/projections/apply') {
        const body = await readJson(req);
        const workspaceId = String(body.workspaceId ?? '');
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        const paths = Array.isArray(body.paths) ? body.paths.map(String) : undefined;
        sendJson(res, 200, { results: projectionService.apply(workspaceId, paths) });
        return;
      }
      if (method === 'GET' && pathname === '/api/search') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        const query = url.searchParams.get('q') ?? '';
        if (!query.trim()) {
          sendJson(res, 200, { events: [], candidates: [], dossier: [], tasks: [] });
          return;
        }
        sendJson(res, 200, store.search(workspaceId, query));
        return;
      }
      if (method === 'GET' && pathname === '/api/overview') {
        const workspaces = store.listWorkspaces();
        const rows = workspaces.map((workspace) => {
          const stats = store.stats(workspace.id);
          const sessions = store.listSessions(workspace.id);
          const lastSessionAt = sessions
            .map((session) => session.startedAt)
            .filter(Boolean)
            .sort()
            .at(-1);
          return {
            workspace: { id: workspace.id, name: workspace.name, rootPath: workspace.rootPath },
            stats,
            lastSessionAt,
          };
        });
        const recent = workspaces
          .flatMap((workspace) =>
            store.listSessions(workspace.id).map((session) => ({
              id: session.id,
              workspaceId: workspace.id,
              workspaceName: workspace.name,
              agent: session.agent,
              title: session.title,
              startedAt: session.startedAt,
            })),
          )
          .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
          .slice(0, 12);
        const totals = rows.reduce(
          (sum, row) => ({
            workspaces: sum.workspaces + 1,
            sessions: sum.sessions + row.stats.sessions,
            events: sum.events + row.stats.events,
            candidates: sum.candidates + row.stats.candidates,
            dossierItems: sum.dossierItems + row.stats.dossierItems,
            handoffs: sum.handoffs + row.stats.handoffs,
          }),
          { workspaces: 0, sessions: 0, events: 0, candidates: 0, dossierItems: 0, handoffs: 0 },
        );
        sendJson(res, 200, { workspaces: rows, recent, totals });
        return;
      }
      if (method === 'GET' && pathname === '/api/agents') {
        sendJson(res, 200, { catalog: catalog(), usage: store.agentUsage() });
        return;
      }
      if (method === 'GET' && pathname === '/api/stats') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        const daysParam = url.searchParams.get('days') ?? 'all';
        const days = daysParam === 'all' ? 0 : Number(daysParam);
        if (!Number.isFinite(days) || days < 0) throw new Error('days must be a non-negative number or all');
        const since = days > 0 ? new Date(Date.now() - days * 86400000).toISOString() : undefined;
        sendJson(res, 200, { ...store.stats(workspaceId, since), days: days || 'all' });
        return;
      }
      if (method === 'GET' && pathname === '/api/tasks') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        sendJson(res, 200, store.listTasks(workspaceId));
        return;
      }
      if (method === 'GET' && pathname === '/api/task-suggestions') {
        const workspaceId = url.searchParams.get('workspaceId') ?? '';
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        sendJson(res, 200, taskSuggestionService.suggest(workspaceId));
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/status') {
        const body = await readJson(req);
        const taskId = String(body.taskId ?? '');
        const status = String(body.status ?? '') as Task['status'];
        if (!['open', 'in-progress', 'review', 'blocked', 'done'].includes(status)) throw new Error('invalid status');
        if (!store.getTask(taskId)) throw new Error('task not found');
        store.updateTaskStatus(taskId, status);
        sendJson(res, 200, store.getTask(taskId));
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await readJson(req);
        const workspaceId = String(body.workspaceId ?? '');
        if (!store.getWorkspace(workspaceId)) throw new Error('workspace not found');
        const task = store.createTask({
          workspaceId,
          title: String(body.title ?? '未命名任务'),
          goal: String(body.goal ?? ''),
          nextStep: body.nextStep ? String(body.nextStep) : undefined,
          acceptance: body.acceptance ? String(body.acceptance) : undefined,
        });
        const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds.map(String) : [];
        for (const sessionId of sessionIds) store.linkSession(task.id, sessionId);
        sendJson(res, 201, store.getTask(task.id) ?? task);
        return;
      }
      if (method === 'POST' && pathname === '/api/tasks/link') {
        const body = await readJson(req);
        const taskId = String(body.taskId ?? '');
        if (!store.getTask(taskId)) throw new Error('task not found');
        const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds.map(String) : [];
        for (const sessionId of sessionIds) store.linkSession(taskId, sessionId);
        sendJson(res, 200, { ok: true, linked: sessionIds.length });
        return;
      }
      if (method === 'GET' && pathname === '/api/task-context') {
        const taskId = url.searchParams.get('taskId') ?? '';
        const task = store.getTask(taskId);
        if (!task) throw new Error('task not found');
        const sessionIds = new Set(store.listTaskSessionIds(taskId));
        const sessions = store
          .sessionIndex()
          .flatMap((entry) => entry.sessions.map((session) => ({ ...session, workspace: entry.workspace })))
          .filter((session) => sessionIds.has(session.id))
          .map((session) => ({ ...session, nativeId: session.id.split(':').slice(2).join(':') }));
        const handoffs = store.listHandoffs(taskId);
        const agents = new Map<
          AgentKind,
          { agent: AgentKind; sessions: number; events: number; failures: number; lastAt: string }
        >();
        for (const session of sessions) {
          const entry =
            agents.get(session.agent) ?? { agent: session.agent, sessions: 0, events: 0, failures: 0, lastAt: session.startedAt };
          entry.sessions += 1;
          entry.events += session.events;
          entry.failures += session.failures;
          if (session.startedAt > entry.lastAt) entry.lastAt = session.startedAt;
          agents.set(session.agent, entry);
        }
        sendJson(res, 200, {
          task,
          sessions,
          agents: [...agents.values()],
          handoffs,
          lastHandoff: handoffs[handoffs.length - 1],
        });
        return;
      }
      if (method === 'GET' && pathname === '/api/task-continue') {
        const taskId = url.searchParams.get('taskId') ?? '';
        const agent = (url.searchParams.get('agent') ?? 'unknown') as AgentKind;
        const task = store.getTask(taskId);
        if (!task) throw new Error('task not found');
        const workspace = store.getWorkspace(task.workspaceId);
        if (!workspace) throw new Error('workspace not found for task');
        const sessionIds = new Set(store.listTaskSessionIds(taskId));
        const sessions = store
          .sessionIndex()
          .flatMap((entry) => entry.sessions.map((session) => ({ ...session, nativeId: session.id.split(':').slice(2).join(':') })))
          .filter((session) => sessionIds.has(session.id))
          .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
        const lastSession = sessions[sessions.length - 1];
        const nativeId = lastSession && lastSession.agent === agent ? lastSession.nativeId : undefined;
        const brief = handoffService.buildBrief(taskId, agent);
        sendJson(res, 200, {
          task,
          agent,
          cwd: workspace.rootPath,
          sessions: sessions.map((session) => ({
            id: session.id,
            agent: session.agent,
            title: session.title,
            startedAt: session.startedAt,
            nativeId: session.nativeId,
          })),
          lastSession,
          brief: brief.text,
          tokens: brief.tokens,
          typed: handoffService.typed(taskId, agent),
          ...launchCommandFor(agent, workspace.rootPath, nativeId),
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/handoff/preview') {
        const body = await readJson(req);
        const taskId = String(body.taskId ?? '');
        const targetAgent = String(body.targetAgent ?? 'antigravity') as AgentKind;
        const brief = body.brief !== undefined ? String(body.brief) : undefined;
        const fields = Array.isArray(body.fields)
          ? body.fields.map(String).filter((field) => BRIEF_FIELD_IDS.includes(field))
          : undefined;
        const options: { brief?: string; fields?: string[] } = {};
        if (brief !== undefined) options.brief = brief;
        if (fields !== undefined) options.fields = fields;
        sendJson(res, 200, handoffService.preview(taskId, targetAgent, options));
        return;
      }
      if (method === 'POST' && pathname === '/api/handoff') {
        const body = await readJson(req);
        const taskId = String(body.taskId ?? '');
        const targetAgent = String(body.targetAgent ?? 'antigravity') as AgentKind;
        const brief = body.brief !== undefined ? String(body.brief) : undefined;
        const fields = Array.isArray(body.fields)
          ? body.fields.map(String).filter((field) => BRIEF_FIELD_IDS.includes(field))
          : undefined;
        const options: { brief?: string; fields?: string[] } = {};
        if (brief !== undefined) options.brief = brief;
        if (fields !== undefined) options.fields = fields;
        const result = handoffService.write(taskId, targetAgent, options);
        sendJson(res, 200, result);
        return;
      }
      if (method === 'GET' && pathname === '/api/handoff/typed') {
        const taskId = url.searchParams.get('taskId') ?? '';
        const targetAgent = (url.searchParams.get('targetAgent') ?? 'antigravity') as AgentKind;
        sendJson(res, 200, handoffService.typed(taskId, targetAgent));
        return;
      }
      if (method === 'GET' && pathname === '/api/handoff/export') {
        const taskId = url.searchParams.get('taskId') ?? '';
        const task = store.getTask(taskId);
        if (!task) throw new Error('task not found');
        const targetAgent = (url.searchParams.get('targetAgent') ?? 'antigravity') as AgentKind;
        const fieldsParam = url.searchParams.get('fields');
        const fields = fieldsParam
          ? fieldsParam
              .split(',')
              .map((field) => field.trim())
              .filter((field) => BRIEF_FIELD_IDS.includes(field))
          : undefined;
        const brief = handoffService.buildBrief(taskId, targetAgent, fields);
        const workspace = store.getWorkspace(task.workspaceId);
        const handoffs = store.listHandoffs().filter((handoff) => handoff.taskId === taskId);
        const workspaceRoot = workspace?.rootPath;
        const relativePath = (value: string): string =>
          workspaceRoot && value.startsWith(`${workspaceRoot}${sep}`) ? value.slice(workspaceRoot.length + 1) : value;
        const sessionIds = new Set(store.listTaskSessionIds(taskId));
        const sessions = store.listSessions(task.workspaceId).filter((session) => sessionIds.has(session.id));
        const payload = sanitizeJson({
          version: '1.0',
          exportedAt: new Date().toISOString(),
          task,
          targetAgent,
          fields: fields ?? null,
          brief: brief.text,
          tokens: brief.tokens,
          typed: handoffService.typed(taskId, targetAgent),
          workspace: workspace
            ? { name: workspace.name, gitRemote: workspace.gitRemote, rootPath: '<workspace>' }
            : null,
          dossier: store.listDossier(task.workspaceId).map((item) => ({ ...item, versions: review.versions(item.id) })),
          candidates: store.listAllCandidates(task.workspaceId),
          handoffs: handoffs.map((handoff) => ({
            ...handoff,
            files: handoff.files?.map((file) => ({ ...file, path: relativePath(file.path) })),
          })),
          sessions,
        }).value;
        sendJson(res, 200, payload);
        return;
      }
      if (method === 'POST' && pathname === '/api/handoff/claim') {
        const body = await readJson(req);
        const handoffId = String(body.handoffId ?? '');
        const claimed = handoffService.claim(handoffId);
        sendJson(res, 200, { claimed, handoff: store.getHandoff(handoffId) });
        return;
      }
      if (method === 'POST' && pathname === '/api/handoff/ack') {
        const body = await readJson(req);
        const handoffId = String(body.handoffId ?? '');
        const acknowledged = handoffService.acknowledge(handoffId);
        sendJson(res, 200, { acknowledged, handoff: store.getHandoff(handoffId) });
        return;
      }
      if (method === 'POST' && pathname === '/api/handoff/outcome') {
        const body = await readJson(req);
        const handoffId = String(body.handoffId ?? '');
        const recorded = handoffService.recordOutcome(handoffId, String(body.outcome ?? ''));
        sendJson(res, 200, { recorded, handoff: store.getHandoff(handoffId) });
        return;
      }
      if (method === 'GET' && pathname === '/api/handoffs') {
        const taskId = url.searchParams.get('taskId') ?? undefined;
        sendJson(res, 200, store.listHandoffs(taskId));
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      sendJson(res, errorStatus(error), { error: error instanceof Error ? error.message : String(error) });
    }
  });

  return {
    server,
    store,
    close: async () => {
      if (autoTimer) clearTimeout(autoTimer);
      for (const watcher of watchers) watcher.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      store.close();
    },
  };
}
