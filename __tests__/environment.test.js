/**
 * Environment check: reports a missing install or a wrong Node.js version in one
 * clear message instead of a cascade of import errors in the other test files.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

describe('environment', () => {
  it('runs a Node.js version that matches package.json "engines"', () => {
    const wanted = String(pkg.engines?.node || '').match(/(\d+)\.(\d+)\.(\d+)/);
    if (!wanted) return;
    const [major, minor, patch] = process.versions.node.split('.').map(Number);
    const [, wMajor, wMinor, wPatch] = wanted.map(Number);
    const tooOld = major < wMajor || (major === wMajor && (minor < wMinor || (minor === wMinor && patch < wPatch)));
    expect(tooOld, `Node.js ${process.versions.node} is older than ${pkg.engines.node}. Switch Node.js (see .nvmrc), then run npm install.`).toBe(false);
  });

  it('has the dev dependencies installed', () => {
    expect(existsSync(resolve(root, 'node_modules')), 'node_modules is missing. Run npm install, then npm test again.').toBe(true);
    const require = createRequire(resolve(root, 'package.json'));
    const missing = Object.keys(pkg.devDependencies || {}).filter((name) => {
      try { require.resolve(`${name}/package.json`); return false; } catch { return !existsSync(resolve(root, 'node_modules', name)); }
    });
    expect(missing, `Missing packages: ${missing.join(', ')}. Run npm install, then npm test again.`).toEqual([]);
  });
});
