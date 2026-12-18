import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const flags = vi.hoisted(() => ({ watch: false }));

// Self-contained site in a sandbox: the project's own src/ is never read.
vi.mock('../scripts/tools/config.js', async importOriginal => {
  const config = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const sandbox = mkdtempSync(resolve(config.ROOT, 'test-sandbox-ejs-layout-'));
  return {
    ...config,
    ROOT: sandbox,
    DIST: resolve(sandbox, 'public'),
    PAGES_DIR: resolve(sandbox, 'src/pages'),
    LAYOUTS_DIR: resolve(sandbox, 'src/layouts'),
    INCLUDE_DIRS: { components: resolve(sandbox, 'src/components') },
    refreshIncludeDirs: () => {},
    DIP: false,
    DIP_PO: '',
    OUTPUT_EXT: '.html',
    USE_PHP_INCLUDE: false,
    PAGE_OUT_PREFIXES: [''],
    get isWatch() { return flags.watch; }
  };
});

import { buildEjs } from '../scripts/builders/ejs.js';
import { DIST, LAYOUTS_DIR, PAGES_DIR, ROOT } from '../scripts/tools/config.js';
import { PROJECT_ROOT, safeRmDirSync } from '../scripts/tools/safety.js';

const LAYOUT = '<!DOCTYPE html><html><head><link rel="stylesheet" href="<%= assetsDir %>assets/css/common.css"></head><body><%- contents %></body></html>';
const page = (front = '') => `---\ntitle: Test\n${front}---\n<main>Page</main>`;
const output = () => readFileSync(resolve(DIST, 'index.html'), 'utf8');

beforeEach(() => {
  flags.watch = false;
  mkdirSync(PAGES_DIR, { recursive: true });
  mkdirSync(LAYOUTS_DIR, { recursive: true });
  writeFileSync(resolve(LAYOUTS_DIR, '_default.ejs'), LAYOUT);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { if (existsSync(ROOT)) safeRmDirSync(ROOT, PROJECT_ROOT); });

describe('page layouts', () => {
  it('wraps pages in the default layout', async () => {
    writeFileSync(resolve(PAGES_DIR, 'index.ejs'), page());
    await buildEjs();
    expect(output()).toContain('assets/css/common.css');
    expect(output()).toContain('<main>Page</main>');
  });

  it('fails the production build when the layout is missing, instead of shipping a page without <head>', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rmSync(resolve(LAYOUTS_DIR, '_default.ejs'));
    writeFileSync(resolve(PAGES_DIR, 'index.ejs'), page());
    await expect(buildEjs()).rejects.toThrow(/Layout not found: src\/layouts\/_default\.ejs \(used by index\.ejs\)/);
    writeFileSync(resolve(PAGES_DIR, 'index.ejs'), page('layout: typo\n'));
    await expect(buildEjs()).rejects.toThrow(/Layout not found: src\/layouts\/typo\.ejs/);
  });

  it('only warns in dev mode so the dev server keeps running', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    flags.watch = true;
    rmSync(resolve(LAYOUTS_DIR, '_default.ejs'));
    writeFileSync(resolve(PAGES_DIR, 'index.ejs'), page());
    await buildEjs();
    expect(output()).toContain('<main>Page</main>');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Layout not found'));
  });

  it('builds a page as written with "layout: false"', async () => {
    rmSync(resolve(LAYOUTS_DIR, '_default.ejs'));
    writeFileSync(resolve(PAGES_DIR, 'index.ejs'), page('layout: false\n'));
    await buildEjs();
    expect(output()).toContain('<main>Page</main>');
    expect(output()).not.toContain('common.css');
  });
});
