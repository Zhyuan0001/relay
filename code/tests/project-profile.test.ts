import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectProfileService } from '../src/application/project-profile-service.ts';

test('project profile scans lockfile, scripts, frameworks, dirs, ci and rules', () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-profile-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'demo-profile',
      scripts: { test: 'node --test', build: 'esbuild' },
      dependencies: { electron: '45', vue: '3' },
      devDependencies: { typescript: '5' },
    }),
    'utf8',
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '', 'utf8');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'docs'));
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(root, '.github', 'workflows', 'build.yml'), '', 'utf8');
  writeFileSync(join(root, 'AGENTS.md'), '', 'utf8');
  writeFileSync(join(root, 'README.md'), '', 'utf8');

  const profile = new ProjectProfileService().scan(root, 'git@example.com:demo.git');
  assert.equal(profile.packageManager, 'pnpm');
  assert.equal(profile.packageName, 'demo-profile');
  assert.ok(profile.scripts.some((script) => script.name === 'test'));
  assert.ok(profile.frameworks.includes('electron'));
  assert.ok(profile.directories.includes('src'));
  assert.ok(profile.directories.includes('docs'));
  assert.ok(profile.ci.includes('build.yml'));
  assert.ok(profile.ruleFiles.includes('AGENTS.md'));
  assert.ok(profile.docs.includes('README.md'));
  assert.equal(profile.gitRemote, 'git@example.com:demo.git');
});
