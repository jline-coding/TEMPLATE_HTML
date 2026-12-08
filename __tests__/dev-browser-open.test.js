import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { shouldOpenBrowser } from '../scripts/build.js';
import { ROOT } from '../scripts/tools/config.js';

const tempDirs = [];

function createTempMarker() {
  const dir = mkdtempSync(join(tmpdir(), 'jline-dev-open-'));
  tempDirs.push(dir);
  return join(dir, '.dev-watch-ppid');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('dev server browser auto-open guard', () => {
  it('keeps npm run dev free of node --watch-path auto-restarts', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts.dev).toMatch(/\bscripts\/build\.js\b.*--watch\b/);
    expect(pkg.scripts.dev).not.toContain('--watch-path');
  });

  it('opens browser on normal initial dev start', () => {
    const markerPath = createTempMarker();
    expect(shouldOpenBrowser({ argv: ['node', 'scripts/build.js', '--watch'], env: {}, ppid: 1001, markerPath })).toBe(true);
  });

  it('respects --no-open flag', () => {
    const markerPath = createTempMarker();
    expect(shouldOpenBrowser({ argv: ['node', 'scripts/build.js', '--watch', '--no-open'], env: {}, ppid: 1001, markerPath })).toBe(false);
  });

  it('opens only once per node --watch-path supervisor session and suppresses re-open on restarts', () => {
    const markerPath = createTempMarker();
    const watchEnv = { WATCH_REPORT_DEPENDENCIES: '1' };

    expect(shouldOpenBrowser({ argv: ['node', 'scripts/build.js', '--watch'], env: watchEnv, ppid: 2002, markerPath })).toBe(true);
    expect(shouldOpenBrowser({ argv: ['node', 'scripts/build.js', '--watch'], env: watchEnv, ppid: 2002, markerPath })).toBe(false);
    expect(shouldOpenBrowser({ argv: ['node', 'scripts/build.js', '--watch'], env: watchEnv, ppid: 2002, markerPath })).toBe(false);

    // A brand-new watch session (new supervisor ppid) opens once again
    expect(shouldOpenBrowser({ argv: ['node', 'scripts/build.js', '--watch'], env: watchEnv, ppid: 3003, markerPath })).toBe(true);
    expect(shouldOpenBrowser({ argv: ['node', 'scripts/build.js', '--watch'], env: watchEnv, ppid: 3003, markerPath })).toBe(false);
  });
});
