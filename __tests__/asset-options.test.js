import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import sharp from 'sharp';

// "USE_WEBP" / "USE_SCSS" in deploy-config.json, tested on a self-contained site in a sandbox.
const flags = vi.hoisted(() => ({ webp: true, scss: true }));

vi.mock('../scripts/tools/config.js', async importOriginal => {
  const config = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const sandbox = mkdtempSync(resolve(config.ROOT, 'test-sandbox-asset-options-'));
  const pages = resolve(sandbox, 'src/pages');
  const dist = resolve(sandbox, 'public');
  const scssDir = resolve(pages, 'assets/scss');
  return {
    ...config,
    ROOT: sandbox,
    DIST: dist,
    PAGES_DIR: pages,
    JS_DIR: resolve(pages, 'assets/js'),
    VENDOR_DIR: resolve(pages, 'assets/vendor'),
    IMAGES_DIR: resolve(pages, 'assets/images'),
    VIDEOS_DIR: resolve(pages, 'assets/videos'),
    SCSS_DIR: scssDir,
    IMAGES_OUT_DIRS: [resolve(dist, 'assets/images')],
    ASSETS_OUT_PREFIXES: ['assets'],
    PAGE_OUT_PREFIXES: [''],
    CSS_OUTPUT_RELS: ['assets/css'],
    getScssDirsInfo: () => ({ scssDir, cssRels: ['assets/css'] }),
    isRenew: false,
    isWatch: false,
    get USE_WEBP() { return flags.webp; },
    get USE_SCSS() { return flags.scss; }
  };
});

import { buildGeneralCopy, buildImages } from '../scripts/builders/assets.js';
import { buildScss } from '../scripts/builders/scss.js';
import { DIST, PAGES_DIR, ROOT } from '../scripts/tools/config.js';
import { PROJECT_ROOT, safeRmDirSync } from '../scripts/tools/safety.js';

const src = (rel) => resolve(PAGES_DIR, 'assets', rel);
const out = (rel) => resolve(DIST, 'assets', rel);
const write = (file, content) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); };

let jpg;

beforeEach(async () => {
  flags.webp = true;
  flags.scss = true;
  safeRmDirSync(resolve(ROOT, 'src'), PROJECT_ROOT);
  safeRmDirSync(DIST, PROJECT_ROOT);
  jpg ??= await sharp({ create: { width: 4, height: 4, channels: 3, background: '#c00' } }).jpeg().toBuffer();
  write(src('images/photo.jpg'), jpg);
  write(src('scss/common.scss'), '$c: red;\n.a { color: $c; }\n');
  write(src('css/common.css'), '.plain   { color:blue }');
});

afterAll(() => safeRmDirSync(ROOT, PROJECT_ROOT));

describe('USE_WEBP', () => {
  it('converts JPG/PNG to WebP by default', async () => {
    await buildImages();
    expect(existsSync(out('images/photo.webp'))).toBe(true);
    expect(existsSync(out('images/photo.jpg'))).toBe(false);
  });

  it('"false" copies JPG/PNG as they are and removes WebP left from an earlier build', async () => {
    await buildImages();
    flags.webp = false;
    await buildImages();
    expect(readFileSync(out('images/photo.jpg')).equals(jpg)).toBe(true);
    expect(existsSync(out('images/photo.webp'))).toBe(false);
  });
});

describe('USE_SCSS', () => {
  it('compiles SCSS by default', async () => {
    await buildScss();
    expect(readFileSync(out('css/common.css'), 'utf8')).toContain('color');
    expect(readFileSync(out('css/common.css'), 'utf8')).toContain('.a');
  });

  it('"false" compiles nothing and ships the plain CSS as written, never the .scss', async () => {
    await buildScss();
    flags.scss = false;
    await buildScss();
    await buildGeneralCopy();
    expect(readFileSync(out('css/common.css'), 'utf8')).toBe('.plain   { color:blue }');
    expect(existsSync(out('scss'))).toBe(false);
  });

  it('"false" does not fail when the project has no scss folder at all', async () => {
    flags.scss = false;
    safeRmDirSync(src('scss'), PROJECT_ROOT);
    await expect(buildScss()).resolves.toBeUndefined();
    await buildGeneralCopy();
    expect(readFileSync(out('css/common.css'), 'utf8')).toBe('.plain   { color:blue }');
  });
});
