// What every run needs apart from its task: the two coding tools, Commonly's
// server and MCP server, and Concord. A batch builds it once, on one machine,
// so all its runs use the same bytes, and a download that fails can't be taken
// for a fault of the arm it was for.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { TOOLS_DIR, installTools } from '../agents/live.mjs';
import * as commonly from '../arms/commonly.mjs';
import * as concord from '../arms/concord.mjs';
import { must } from './sh.mjs';

const IMAGE = 'commonly-server.tar';
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] });

// Folders are packed under the names the runs look for them by, relative to the
// folder that holds them all.
export async function packKit(file, root) {
  await installTools();
  await commonly.build();
  await concord.build();
  const scratch = mkdtempSync(join(tmpdir(), 'bench-kit-'));
  await must('docker', ['save', '-o', join(scratch, IMAGE), commonly.SERVER_IMAGE], { timeoutMs: 900_000 });
  const folders = [TOOLS_DIR, commonly.MCP_DIR, concord.HERE].map((dir) => relative(root, join(dir, 'node_modules')));
  run('tar', ['-czf', file, '-C', scratch, IMAGE, '-C', root, ...folders]);
}

export async function unpackKit(file, root) {
  run('tar', ['-xzf', file, '-C', root]);
  await must('docker', ['load', '-i', join(root, IMAGE)], { timeoutMs: 900_000 });
}
