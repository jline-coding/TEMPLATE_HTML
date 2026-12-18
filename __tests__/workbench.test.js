import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { resolve } from 'path';

// Build into a unique sandbox, even while the real dev server is running.
// The Workbench SCSS scaffolding is a self-made fixture, so the test does not depend on
// the project's own workbench/ or src/ styles (which developers are free to change).
// Only the catalog UI (template tooling, not project content) is read from the template.
vi.mock('../scripts/tools/config.js', async (importOriginal) => {
  const config = await importOriginal();
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('fs');
  const { dirname } = await import('path');
  const output = mkdtempSync(resolve(config.ROOT, 'test-sandbox-workbench-'));
  const wb = resolve(output, 'workbench');
  const fixtures = {
    'scss/global.scss': '@mixin mq($bp) { @media (min-width: 768px) { @content; } }\n',
    'scss/foundation.scss': 'body { margin: 0; }\n',
    'scss/utilities.scss': '.u-hidden { display: none; }\n',
    'scss/layout/_index.scss': '@use "container";\n',
    'scss/layout/_container.scss': '@use "../global" as *;\n.l-container { width: 100%; @include mq(md) { max-width: 1200px; } }\n',
    'scss/component/_index.scss': '// Component SCSS\n'
  };
  for (const [file, content] of Object.entries(fixtures)) {
    mkdirSync(dirname(resolve(wb, file)), { recursive: true });
    writeFileSync(resolve(wb, file), content, 'utf8');
  }
  // Git does not preserve empty directories. Reproduce a fresh checkout
  // of a project whose component library has been cleared.
  return {
    ...config,
    WORKBENCH_DIR: wb,
    WORKBENCH_SCSS_DIR: resolve(wb, 'scss/component'),
    WORKBENCH_LAYOUT_DIR: resolve(wb, 'scss/layout'),
    WORKBENCH_JS_DIR: resolve(wb, 'js'),
    WORKBENCH_OUT_DIR: resolve(output, 'out'),
    WORKBENCH_COMPONENTS_DIR: resolve(output, 'missing-components')
  };
});

import { WORKBENCH_DIR, WORKBENCH_COMPONENTS_DIR, WORKBENCH_LAYOUT_DIR, WORKBENCH_OUT_DIR } from '../scripts/tools/config.js';
import { cleanWorkbench, buildWorkbenchScss, buildWorkbench } from '../scripts/builders/workbench.js';
import * as componentService from '../scripts/tools/component-service.js';
import { syncSnippets } from '../scripts/sync-snippets.js';
import { PROJECT_ROOT, safeRmDirSync } from '../scripts/tools/safety.js';

describe('Dual-Environment Workbench System', () => {
  beforeEach(() => cleanWorkbench());
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => {
    cleanWorkbench();
    safeRmDirSync(resolve(WORKBENCH_DIR, '..'), PROJECT_ROOT);
  });
  it('should keep the base workbench isolated without requiring optional component directories', () => {
    expect(existsSync(WORKBENCH_DIR)).toBe(true);
    expect(existsSync(WORKBENCH_COMPONENTS_DIR)).toBe(false);
    expect(existsSync(resolve(WORKBENCH_DIR, 'scss/global.scss'))).toBe(true);
    expect(existsSync(WORKBENCH_LAYOUT_DIR)).toBe(true);
  });

  it('should compile workbench SCSS with its base layout', async () => {
    cleanWorkbench();
    await buildWorkbenchScss();
    const cssPath = resolve(WORKBENCH_OUT_DIR, 'workbench.css');
    expect(existsSync(cssPath)).toBe(true);
    const cssContent = readFileSync(cssPath, 'utf8');
    expect(cssContent).toContain('.l-container');
  });

  it('still compiles when the project has no layout/container stylesheet', async () => {
    const container = resolve(WORKBENCH_LAYOUT_DIR, '_container.scss');
    const saved = readFileSync(container, 'utf8');
    rmSync(container);
    writeFileSync(resolve(WORKBENCH_LAYOUT_DIR, '_index.scss'), '', 'utf8');
    try {
      await buildWorkbenchScss();
      expect(existsSync(resolve(WORKBENCH_OUT_DIR, 'workbench.css'))).toBe(true);
    } finally {
      writeFileSync(container, saved, 'utf8');
      writeFileSync(resolve(WORKBENCH_LAYOUT_DIR, '_index.scss'), '@use "container";\n', 'utf8');
    }
  });

  it('should cleanly remove __workbench in cleanWorkbench() for production', () => {
    mkdirSync(WORKBENCH_OUT_DIR, { recursive: true });
    writeFileSync(resolve(WORKBENCH_OUT_DIR, 'index.html'), '<!DOCTYPE html>');
    expect(existsSync(WORKBENCH_OUT_DIR)).toBe(true);
    cleanWorkbench();
    expect(existsSync(WORKBENCH_OUT_DIR)).toBe(false);
  });

  it('should generate snippets from workbench/components/', () => {
    const snippets = syncSnippets({ quiet: true });
    expect(snippets).toBeDefined();
    const keys = Object.keys(snippets);
    expect(Array.isArray(keys)).toBe(true);
  });

  it('should generate valid Showroom HTML with sidebar navigation and CSS isolation guard', async () => {
    await buildWorkbench({ force: true });
    const htmlPath = resolve(WORKBENCH_OUT_DIR, 'index.html');
    const cssPath = resolve(WORKBENCH_OUT_DIR, 'workbench.css');

    expect(existsSync(htmlPath)).toBe(true);
    expect(existsSync(cssPath)).toBe(true);

    const html = readFileSync(htmlPath, 'utf8');
    const css = readFileSync(cssPath, 'utf8');

    // Structural assertions
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('class="cs-sidebar"');
    expect(html).toContain('id="cs-filter-input"');
    expect(html).toContain('class="cs-nav"');

    // The site layers (foundation, utilities, layout) are compiled into the preview CSS.
    expect(css).toContain('.u-hidden');
    expect(css).toContain('.l-container');

    // Site CSS and component scripts load only inside the preview frames, never on the Workbench page.
    const frameHead = html.match(/<template id="cs-frame-head"[^>]*>([\s\S]*?)<\/template>/);
    expect(frameHead).not.toBeNull();
    expect(frameHead[1]).toContain('./workbench.css');
    const pageOnly = html.replace(frameHead[0], '');
    expect(pageOnly).not.toContain('./workbench.css');
    expect(pageOnly).not.toMatch(/<script[^>]+src="\.\/js\//);
    expect(pageOnly).toContain('./catalog.js');
  });

  it('should build an empty showroom without requiring library components', async () => {
    vi.spyOn(componentService, 'getRegistry').mockReturnValue([]);
    cleanWorkbench();

    await buildWorkbench({ force: true });

    const html = readFileSync(resolve(WORKBENCH_OUT_DIR, 'index.html'), 'utf8');
    const css = readFileSync(resolve(WORKBENCH_OUT_DIR, 'workbench.css'), 'utf8');
    expect(html).toContain('class="cs-empty-state"');
    expect(html).toMatch(/id="cs-clear-workbench"[^>]*disabled/s);
    expect(html).toContain('data-count="0"');
    expect(html).not.toContain('class="cs-section"');
    expect(css).toContain('.l-container');
  });

});
