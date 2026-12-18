/**
 * Project health checks for the Workbench.
 *
 * These tests read the project's own workbench/ and src/ and adapt to them:
 * every registered component is checked, and optional features (inview, web fonts)
 * are only checked when the project uses them. Template tooling is covered by the
 * fixture-based tests in the other files of this folder.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import * as sass from 'sass-embedded';

const root = fileURLToPath(new URL('..', import.meta.url));

// Build into a disposable folder so a running dev server keeps serving its own Workbench.
const outDir = mkdtempSync(join(root, '.wb-out-'));
process.env.WORKBENCH_OUT_DIR = relative(root, outDir);

const { WORKBENCH_DIR, WORKBENCH_LAYOUT_DIR, WORKBENCH_OUT_DIR, USE_SCSS } = await import('../scripts/tools/config.js');
const { buildWorkbench, cleanWorkbench } = await import('../scripts/builders/workbench.js');
const { getRegistry } = await import('../scripts/tools/component-service.js');

const registry = getRegistry();
const stylesheets = registry.filter((item) => item.scssFile).map((item) => ({
  ...item,
  folder: existsSync(resolve(WORKBENCH_LAYOUT_DIR, item.scssFile)) ? 'layout' : 'component',
  module: item.scssFile.replace(/^_/, '').replace(/\.scss$/, '')
}));
const siteHeader = ['src/header.php', 'src/layouts/_default.ejs'].map((p) => resolve(root, p)).find(existsSync);
const siteFontLinks = siteHeader
  ? readFileSync(siteHeader, 'utf8').match(/<link\b[^>]*?(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|adobe)[^>]*?>/gi) || []
  : [];
const siteAssets = ['src/pages/assets', 'src/assets'].map((p) => resolve(root, p)).find(existsSync);
const hasInview = existsSync(resolve(WORKBENCH_DIR, 'scss/inview.scss')) && (
  (siteAssets && existsSync(resolve(siteAssets, 'scss/component/_inview.scss'))) ||
  existsSync(resolve(WORKBENCH_DIR, 'scss/component/_inview.scss'))
);
const read = (name) => readFileSync(resolve(WORKBENCH_OUT_DIR, name), 'utf8');

// "USE_SCSS": "false" → the project writes plain CSS and has no Workbench: nothing to check.
describe.skipIf(!USE_SCSS)('Workbench health for this project', () => {
  // Build once. When the build fails, the first test reports why and the others skip.
  let buildError = null;
  beforeAll(async () => {
    try {
      await buildWorkbench({ force: true });
    } catch (err) {
      buildError = err;
    }
  });
  afterAll(() => rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const needsBuild = (ctx) => { if (buildError) ctx.skip(); };

  it('builds the Showroom and loads no missing files', () => {
    if (buildError) {
      throw new Error(`Workbench build failed. Fix the file named below, then run npm test again.\n${buildError.message}`);
    }
    for (const name of ['index.html', 'workbench.css']) {
      expect(existsSync(resolve(WORKBENCH_OUT_DIR, name)), `Workbench output is missing ${name}`).toBe(true);
    }
    const html = read('index.html');
    expect(html).toMatch(/<!DOCTYPE html>/i);
    expect(html).toContain('class="cs-sidebar"');
    expect(html).toContain('id="cs-filter-input"');

    const pages = [html];
    if (existsSync(resolve(WORKBENCH_OUT_DIR, 'inview.html'))) pages.push(read('inview.html'));
    for (const page of pages) {
      for (const [, url] of page.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="(\.{1,2}\/[^"?#]+)/g)) {
        const file = url.startsWith('../')
          ? resolve(siteAssets || root, url.replace(/^\.\.\/(?:assets\/)?/, ''))
          : resolve(WORKBENCH_OUT_DIR, url.slice(2));
        expect(existsSync(file), `Workbench page loads a missing file: ${url}`).toBe(true);
      }
    }
  });

  it('loads site CSS and component scripts only inside the preview frames', (ctx) => {
    needsBuild(ctx);
    const html = read('index.html');
    const frameHead = html.match(/<template id="cs-frame-head"[^>]*>([\s\S]*?)<\/template>/);
    if (!frameHead) ctx.skip();
    expect(frameHead[1]).toMatch(/\.\/workbench\.css/);
    const pageOnly = html.replace(frameHead[0], '');
    expect(pageOnly).not.toMatch(/\.\/workbench\.css/);
    expect(pageOnly).not.toMatch(/<script[^>]+src="\.\/js\//);
    expect(pageOnly).toMatch(/\.\/catalog\.js/);
  });

  it('lists every Workbench component in the Showroom', (ctx) => {
    needsBuild(ctx);
    const html = read('index.html');
    for (const item of registry) {
      expect(html.includes(`id="sec-${item.name}"`), `Component "${item.name}" (workbench/components/${item.ejsFile}) is missing from the Showroom`).toBe(true);
    }
  });

  it.skipIf(siteFontLinks.length === 0)('loads the same web fonts as the site', (ctx) => {
    needsBuild(ctx);
    const html = read('index.html');
    for (const link of siteFontLinks) {
      const href = link.match(/href="([^"]+)"/)?.[1];
      if (href) expect(html.includes(href), `Workbench does not load the site font ${href}`).toBe(true);
    }
  });

  it.skipIf(!hasInview)('builds the inview Showroom when the project uses inview', (ctx) => {
    needsBuild(ctx);
    expect(existsSync(resolve(WORKBENCH_OUT_DIR, 'inview.html')), 'inview.html should be generated').toBe(true);
    expect(read('inview.css')).toMatch(/\.c-inview/);
  });

  it('cleanWorkbench removes the Workbench output', (ctx) => {
    needsBuild(ctx);
    cleanWorkbench();
    expect(existsSync(WORKBENCH_OUT_DIR)).toBe(false);
  });
});

describe.skipIf(!USE_SCSS || stylesheets.length === 0)('every Workbench component stylesheet compiles on its own', () => {
  it.each(stylesheets.map((item) => [`${item.folder}/${item.scssFile}`, item]))('%s', async (_label, item) => {
    try {
      await sass.compileStringAsync(`@use "scss/${item.folder}/${item.module}";\n`, { loadPaths: [WORKBENCH_DIR], style: 'compressed' });
    } catch (err) {
      throw new Error(`workbench/scss/${item.folder}/${item.scssFile} does not compile:\n${err.message}`);
    }
  });
});
