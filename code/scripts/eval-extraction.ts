import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventStore } from '../src/infrastructure/event-store.ts';
import { IngestService } from '../src/application/ingest-service.ts';
import { ExtractionService } from '../src/application/extraction-service.ts';
import { QoderAdapter, ClaudeFixtureAdapter } from '../src/infrastructure/adapters/qoder.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, '../fixtures');

const expected = [
  ['release', '版本号保持 3.1.0，只改产物名'],
  ['banned', '不要用 Tauri，改用 Electron'],
  ['command', '使用 pnpm'],
  ['banned', '不要使用 npm'],
  ['command', '优先使用 pnpm'],
  ['structure', '文件主要放在 docs/'],
  ['environment', 'node --version'],
  ['command', 'pnpm run build'],
  ['command', 'npm install'],
  ['command', 'pnpm run lint'],
  ['testing', 'pnpm test'],
] as const;

const root = mkdtempSync(join(tmpdir(), 'relay-eval-'));
try {
  const store = new EventStore(join(root, 'eval.db'));
  const ingest = new IngestService(store);
  const workspace = ingest.register(join(root, 'workspace'), 'eval');
  ingest.import(workspace.id, [new QoderAdapter()], [join(fixtures, 'qoder')]);
  ingest.import(workspace.id, [new ClaudeFixtureAdapter()], [join(fixtures, 'claude')]);
  new ExtractionService(store).extract(workspace.id);
  const actual = store.listAllCandidates(workspace.id).map((item) => [item.category, item.statement]);
  const expectedKeys = new Set(expected.map(([category, statement]) => `${category}\u0000${statement}`));
  const actualKeys = new Set(actual.map(([category, statement]) => `${category}\u0000${statement}`));
  const truePositive = [...actualKeys].filter((key) => expectedKeys.has(key));
  const falsePositive = [...actualKeys].filter((key) => !expectedKeys.has(key));
  const falseNegative = [...expectedKeys].filter((key) => !actualKeys.has(key));
  const precision = actualKeys.size ? truePositive.length / actualKeys.size : 1;
  const recall = expectedKeys.size ? truePositive.length / expectedKeys.size : 1;
  console.log(`fixture extraction: expected=${expectedKeys.size} actual=${actualKeys.size}`);
  console.log(`TP=${truePositive.length} FP=${falsePositive.length} FN=${falseNegative.length}`);
  console.log(`precision=${(precision * 100).toFixed(1)}% recall=${(recall * 100).toFixed(1)}%`);
  if (falsePositive.length) console.log('FP:', falsePositive.map((key) => key.replace('\u0000', ' | ')));
  if (falseNegative.length) console.log('FN:', falseNegative.map((key) => key.replace('\u0000', ' | ')));
  store.close();
  if (falsePositive.length || falseNegative.length) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
