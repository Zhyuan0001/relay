import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

export interface ProjectProfile {
  rootPath: string;
  gitRemote?: string;
  packageName?: string;
  packageManager?: PackageManager;
  scripts: Array<{ name: string; command: string }>;
  frameworks: string[];
  directories: string[];
  ci: string[];
  ruleFiles: string[];
  docs: string[];
}

const LOCKFILES: Array<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

const FRAMEWORK_RE =
  /^(electron|vue|react|next|vite|typescript|element-plus|echarts|better-sqlite3|fastify|express|prisma|zustand|tailwindcss|vitest|jest|playwright|mocha|esbuild|svelte|nuxt|angular)$/i;

const DIRECTORY_CANDIDATES = ['src', 'docs', 'tests', 'scripts', 'fixtures', 'build', 'ui', 'app', 'packages', 'public', 'assets'];

const RULE_FILE_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'CONVENTIONS.md',
  '.windsurfrules',
  '.clinerules',
  '.roo/rules',
  '.cursor/rules',
  '.qoder/rules',
  '.kiro/steering',
];

export class ProjectProfileService {
  scan(rootPath: string, gitRemote?: string): ProjectProfile {
    const profile: ProjectProfile = {
      rootPath,
      gitRemote,
      scripts: [],
      frameworks: [],
      directories: [],
      ci: [],
      ruleFiles: [],
      docs: [],
    };

    for (const [file, manager] of LOCKFILES) {
      if (existsSync(join(rootPath, file))) {
        profile.packageManager = manager;
        break;
      }
    }

    const packagePath = join(rootPath, 'package.json');
    if (existsSync(packagePath)) {
      try {
        const pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as {
          name?: string;
          scripts?: Record<string, string>;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        profile.packageName = pkg.name;
        profile.scripts = Object.entries(pkg.scripts ?? {}).map(([name, command]) => ({ name, command }));
        const dependencies = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        profile.frameworks = Object.keys(dependencies)
          .filter((name) => FRAMEWORK_RE.test(name))
          .sort();
      } catch {
        // malformed package.json is left as a gap in the profile
      }
    }

    for (const directory of DIRECTORY_CANDIDATES) {
      const path = join(rootPath, directory);
      if (existsSync(path) && statSync(path).isDirectory()) profile.directories.push(directory);
    }

    const workflows = join(rootPath, '.github', 'workflows');
    if (existsSync(workflows) && statSync(workflows).isDirectory()) {
      profile.ci = readdirSync(workflows).filter((name) => /\.(ya?ml)$/i.test(name));
    }

    for (const file of RULE_FILE_CANDIDATES) {
      if (existsSync(join(rootPath, file))) profile.ruleFiles.push(file);
    }

    for (const doc of ['README.md', 'docs']) {
      if (existsSync(join(rootPath, doc))) profile.docs.push(doc);
    }

    return profile;
  }
}
