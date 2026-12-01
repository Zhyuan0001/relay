import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

export interface ManagedBlock {
  block: string;
  hash: string;
  content: string;
}

export interface WorkspaceFile {
  name: string;
  path: string;
  exists: boolean;
  content: string;
  blocks: ManagedBlock[];
  truncated?: boolean;
  error?: string;
}

const FILES = ['AGENTS.md', 'CLAUDE.md', 'HANDOFF.md', 'GEMINI.md', 'CONVENTIONS.md'];
const BLOCK_RE = /<!-- relay:begin ([\w-]+) hash=([0-9a-f]+) -->\r?\n?([\s\S]*?)<!-- relay:end \1 -->/g;
const MAX_BYTES = 200_000;

export class WorkspaceFilesService {
  scan(rootPath: string): WorkspaceFile[] {
    return FILES.map((name) => {
      const path = join(rootPath, name);
      if (!existsSync(path)) return { name, path, exists: false, content: '', blocks: [] };
      const info = lstatSync(path);
      if (info.isSymbolicLink() || !info.isFile()) {
        return { name, path, exists: false, content: '', blocks: [], error: 'not a regular file' };
      }
      const length = Math.min(info.size, MAX_BYTES);
      const buffer = Buffer.alloc(length);
      const fd = openSync(path, 'r');
      let bytes = 0;
      try {
        bytes = length > 0 ? readSync(fd, buffer, 0, length, 0) : 0;
      } finally {
        closeSync(fd);
      }
      const content = buffer.subarray(0, bytes).toString('utf8');
      const blocks: ManagedBlock[] = [];
      const re = new RegExp(BLOCK_RE.source, 'g');
      let match: RegExpExecArray | null;
      while ((match = re.exec(content))) {
        blocks.push({ block: match[1], hash: match[2], content: match[3].trim() });
      }
      return { name, path, exists: true, content, blocks, truncated: info.size > length };
    });
  }
}
