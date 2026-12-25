// Runs vitest from the project's real path. On Windows, a terminal opened at
// "d:\..." instead of "D:\..." makes Node load vitest twice, and every test
// file then fails with "failed to find the runner".
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';

const root = realpathSync.native(process.cwd()).replace(/^[a-z]:/, (d) => d.toUpperCase());
const vitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
const { status } = spawnSync(process.execPath, [vitest, 'run', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
process.exit(status ?? 1);
