/**
 * scripts/builders/workbench.js
 * Dedicated Workbench Showcase Builder
 * Isolates all Developer Showcase logic from the Client Build Pipeline.
 * 
 * In watch/dev mode: Generates DIST/__workbench/index.html and workbench.css
 * In production build: Guaranteed ZERO presence in DIST/
 */

import { existsSync, readFileSync, writeFileSync, rmSync, copyFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import ejs from 'ejs';
import * as sass from 'sass-embedded';

import {
  ROOT, DIST, isWatch, OUTPUT_EXT, SITE_URL, LAYOUTS_DIR, ASSETS_OUT_PREFIXES,
  WORKBENCH_DIR, WORKBENCH_CATALOG_DIR, WORKBENCH_COMPONENTS_DIR, WORKBENCH_OUT_DIR, WORKBENCH_JS_DIR,
  WORKBENCH_SCSS_DIR, WORKBENCH_LAYOUT_DIR,
  CLIENT_SCSS_DIR, CLIENT_LAYOUT_DIR
} from '../tools/config.js';
import { ensureDir } from '../tools/utils.js';
import { safeRmDirSync, getDevSessionToken } from '../tools/safety.js';
import { syncSnippets } from '../sync-snippets.js';
import { getRegistry, getWorkbenchRevision, parseComponentMetadata } from '../tools/component-service.js';

const CATALOG_EJS = resolve(WORKBENCH_CATALOG_DIR, 'catalog.ejs');
const CATALOG_CSS = resolve(WORKBENCH_CATALOG_DIR, 'catalog.css');
const CATALOG_JS = resolve(WORKBENCH_CATALOG_DIR, 'catalog.js');
const INVIEW_EJS = resolve(WORKBENCH_CATALOG_DIR, 'inview.ejs');
const INVIEW_CSS = resolve(WORKBENCH_CATALOG_DIR, 'inview.css');
const INVIEW_JS = resolve(WORKBENCH_CATALOG_DIR, 'inview.js');
// Site assets reused by the Workbench pages (WordPress theme: src/assets, static site: src/pages/assets).
const SITE_ASSETS_SRC = existsSync(resolve(ROOT, 'src/pages/assets')) ? resolve(ROOT, 'src/pages/assets') : resolve(ROOT, 'src/assets');
// The same assets as seen from /__workbench/.
const SITE_ASSETS_URL = `../${ASSETS_OUT_PREFIXES && ASSETS_OUT_PREFIXES[0] ? ASSETS_OUT_PREFIXES[0] + '/' : ''}`;
const COMPONENT_JS_OUT_DIR = resolve(WORKBENCH_OUT_DIR, 'js');

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shortHash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 10);

/**
 * Component SCSS is written for the site CSS folder, so url(../images/...) must point
 * at the site assets once compiled into /__workbench/.
 */
export function rebaseAssetUrls(css) {
  return css.replace(/url\(\s*(['"]?)\.\.\/(?=(?:images|img|fonts|videos|vendor)\/)/g, `url($1${SITE_ASSETS_URL}`);
}

/** Tag for a site asset, or '' when the project does not have the file (no 404s). */
function siteAssetTag(relPath) {
  if (!relPath || !existsSync(resolve(SITE_ASSETS_SRC, relPath))) return '';
  const url = SITE_ASSETS_URL + relPath;
  return relPath.endsWith('.css') ? `<link rel="stylesheet" href="${url}">` : `<script src="${url}" defer></script>`;
}

/** The project's jQuery build, whatever its version number. */
function findJquery() {
  const dir = resolve(SITE_ASSETS_SRC, 'vendor/jquery');
  if (!existsSync(dir)) return '';
  const file = readdirSync(dir).filter((f) => /^jquery-\d[\w.-]*\.min\.js$/i.test(f)).sort().pop();
  return file ? `vendor/jquery/${file}` : '';
}

/**
 * Write each workbench/js file on its own, so one broken or conflicting file cannot stop the
 * others, and work out which site libraries the component scripts need.
 */
function prepareComponentScripts() {
  rmSync(COMPONENT_JS_OUT_DIR, { recursive: true, force: true });
  rmSync(resolve(WORKBENCH_OUT_DIR, 'components.js'), { force: true });
  const files = existsSync(WORKBENCH_JS_DIR) ? readdirSync(WORKBENCH_JS_DIR).filter((f) => f.endsWith('.js')).sort() : [];
  let allJs = '';
  const tags = [];
  for (const file of files) {
    const content = readFileSync(resolve(WORKBENCH_JS_DIR, file), 'utf8');
    if (!content.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|['"]use strict['"];?/g, '').trim()) continue;
    allJs += content + '\n';
    ensureDir(COMPONENT_JS_OUT_DIR);
    // Own function scope per file: top-level const/let in two files cannot collide.
    writeFileSync(resolve(COMPONENT_JS_OUT_DIR, file), ';(function () {\n' + content + '\n})();\n', 'utf8');
    tags.push(`<script src="./js/${file}?v=${shortHash(content)}" defer></script>`);
  }
  const needsSlick = /\bslick\b/i.test(allJs);
  const needsJquery = needsSlick || /\bjQuery\b|(^|[^\w$.])\$\s*\(/m.test(allJs);
  return {
    componentScriptTags: tags.join('\n  '),
    siteStyleTags: needsSlick ? siteAssetTag('vendor/slick/slick.css') : '',
    siteScriptTags: [
      needsJquery ? siteAssetTag(findJquery()) : '',
      needsSlick ? siteAssetTag('vendor/slick/slick.min.js') : '',
      siteAssetTag('js/inview.js'),
    ].filter(Boolean).join('\n  '),
  };
}

/**
 * Remove any workbench remnants from DIST (Production Guard)
 */
export function cleanWorkbench() {
  if (existsSync(WORKBENCH_OUT_DIR)) {
    safeRmDirSync(WORKBENCH_OUT_DIR, ROOT);
    if (existsSync(WORKBENCH_OUT_DIR)) throw new Error(`Could not remove Workbench output: ${WORKBENCH_OUT_DIR}`);
  }
}

/**
 * Compile Workbench SCSS preview
 * Smart Priority: Prioritizes customized site SCSS (src/) if it has real rules,
 * and seamlessly falls back to workbench/ templates for uninstalled/stub components.
 */
async function compileWorkbenchScss() {
  try {
    let dynamicScss = `@use "sass:math";\n`;
    dynamicScss += `@use "scss/global" as *;\n`;
    dynamicScss += `@use "scss/foundation";\n`;
    dynamicScss += `@use "scss/utilities";\n`;
    // The base container is optional: a project may remove or rename it.
    if (existsSync(resolve(WORKBENCH_LAYOUT_DIR, '_container.scss')) || existsSync(resolve(WORKBENCH_LAYOUT_DIR, 'container.scss'))) {
      dynamicScss += `@use "scss/layout/container";\n`;
    }

    const registry = getRegistry();
    const scssImports = [];

    // Strictly compile from canonical workbench/ repository (Pure Design System Sandbox)
    for (const item of registry) {
      if (item.scssFile) {
        const inLayout = existsSync(resolve(WORKBENCH_LAYOUT_DIR, item.scssFile));
        const cleanName = item.scssFile.replace(/^_/, '').replace(/\.scss$/, '');
        if (cleanName === 'container') continue;
        const relPath = `scss/${inLayout ? 'layout' : 'component'}/${cleanName}`;
        scssImports.push(`@use "${relPath}";`);
      }
    }

    dynamicScss += '\n/* Canonical Component & Layout Modules */\n' + Array.from(new Set(scssImports)).join('\n') + '\n';

    const result = await sass.compileStringAsync(dynamicScss, {
      loadPaths: [WORKBENCH_DIR],
      style: 'expanded',
      sourceMap: false
    });
    ensureDir(WORKBENCH_OUT_DIR);
    writeFileSync(resolve(WORKBENCH_OUT_DIR, 'workbench.css'), rebaseAssetUrls(result.css), 'utf8');

    // Compile inview.scss directly importing site global, reset, base, inview (only if inview component is installed)
    const INVIEW_SCSS = resolve(WORKBENCH_DIR, 'scss/inview.scss');
    const inviewDepExists = existsSync(resolve(SITE_ASSETS_SRC, 'scss/component/_inview.scss')) ||
                            existsSync(resolve(WORKBENCH_DIR, 'scss/component/_inview.scss'));
    if (existsSync(INVIEW_SCSS) && inviewDepExists) {
      try {
        const inviewResult = await sass.compileAsync(INVIEW_SCSS, {
          loadPaths: [WORKBENCH_DIR, resolve(SITE_ASSETS_SRC, 'scss')],
          style: 'expanded',
          sourceMap: false
        });
        writeFileSync(resolve(WORKBENCH_OUT_DIR, 'inview.css'), rebaseAssetUrls(inviewResult.css), 'utf8');
        return;
      } catch (inviewErr) {
        console.warn('[workbench] Optional inview.scss build skipped:', inviewErr.message);
      }
    }
    // No inview stylesheet this time: drop a stale one so the inview page is hidden, not unstyled.
    rmSync(resolve(WORKBENCH_OUT_DIR, 'inview.css'), { force: true });
  } catch (err) {
    console.error('[workbench] SCSS build error:', err.message);
    throw err;
  }
}

/**
 * Build Full Workbench Showcase HTML & Assets
 */
let pendingBuild = Promise.resolve();
function enqueue(task) {
  const next = pendingBuild.then(task);
  pendingBuild = next.catch(() => {});
  return next;
}

export function buildWorkbench(options = {}) {
  return enqueue(() => buildWorkbenchInternal(options));
}

/** Rebuild only workbench.css; queued with full builds so an older compile never overwrites a newer one. */
export function buildWorkbenchScss() {
  return enqueue(compileWorkbenchScss);
}

async function buildWorkbenchInternal(options = {}) {
  // Only build workbench in watch / dev mode unless explicitly forced!
  if (!isWatch && !options.force) {
    cleanWorkbench();
    return;
  }

  if (!existsSync(CATALOG_EJS)) {
    return;
  }

  ensureDir(WORKBENCH_OUT_DIR);

  // 1. Compile Workbench SCSS
  await compileWorkbenchScss();
  const hasInviewPage = existsSync(INVIEW_EJS) && existsSync(resolve(WORKBENCH_OUT_DIR, 'inview.css'));

  // 2. Discover and render all components in workbench/components/ using registry (auto-sorted by design system hierarchy)
  const componentModules = getRegistry()
    .map(item => {
      const ejsPath = resolve(WORKBENCH_COMPONENTS_DIR, item.ejsFile);
      const raw = existsSync(ejsPath) ? readFileSync(ejsPath, 'utf8') : '';
      const { content: cleanRaw } = parseComponentMetadata(raw);
      let renderedContent = cleanRaw;

      const mockFile = {
        data: {
          page: 'top',
          title: item.title,
          description: '',
          isTop: true
        },
        path: ejsPath
      };

      try {
        renderedContent = ejs.render(cleanRaw, {
          file: mockFile,
          data: mockFile.data,
          assetsDir: '../',
          layoutsDir: LAYOUTS_DIR,
          componentsDir: WORKBENCH_COMPONENTS_DIR,
          ext: OUTPUT_EXT,
          siteUrl: SITE_URL,
          includeComponent: (name) => {
            const cand = [
              resolve(WORKBENCH_COMPONENTS_DIR, `_${name}.ejs`),
              resolve(WORKBENCH_COMPONENTS_DIR, `${name}.ejs`)
            ];
            for (const c of cand) {
              if (existsSync(c)) {
                try {
                  return ejs.render(readFileSync(c, 'utf8'), {
                    file: mockFile,
                    data: mockFile.data,
                    assetsDir: '../',
                    ext: OUTPUT_EXT,
                    siteUrl: SITE_URL,
                    includeComponent: () => ''
                  });
                } catch {
                  return '';
                }
              }
            }
            return '';
          }
        });
      } catch (err) {
        console.error(`[workbench] Error rendering component "${item.name}":`, err.message);
        renderedContent = `<div role="alert" style="padding:16px;border:1px dashed #d63638;color:#d63638;font:13px/1.6 monospace;white-space:pre-wrap">${escapeHtml(`${item.ejsFile}: ${err.message}`)}</div>`;
      }

      return {
        ...item,
        revision: createHash('sha256').update(raw).digest('hex'),
        file: item.ejsFile,
        isLayout: item.category === 'layout',
        content: renderedContent,
        rawContent: raw,
        renderedContent
      };
    });

  // 3. Auto-extract Font links from site layout (_default.ejs) so Workbench inherits site fonts!
  const defaultLayoutPath = resolve(LAYOUTS_DIR, '_default.ejs');
  let siteFontLinks = '';
  if (existsSync(defaultLayoutPath)) {
    const layoutContent = readFileSync(defaultLayoutPath, 'utf8');
    const matches = layoutContent.match(/<link\b[^>]*?(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|adobe)[^>]*?>|<script\b[^>]*?use\.typekit\.net[^>]*><\/script>/gi);
    if (matches && matches.length > 0) {
      siteFontLinks = matches.join('\n  ');
    }
  }
  if (!siteFontLinks) {
    // The site layout loads no web fonts: preview with the template's default families and say so.
    console.warn('[workbench] No web font <link> found in the site layout (_default.ejs); the preview uses the template fallback fonts (Barlow, Noto Sans JP, Roboto).');
    siteFontLinks =`<link rel="preconnect" href="https://fonts.googleapis.com">\n  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n  <link href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;700&family=Noto+Sans+JP:wght@400;500;700&family=Roboto:wght@400;500;700&display=swap" rel="stylesheet">`;
  }

  // 4. Render catalog.ejs
  try {
    const assetTags = prepareComponentScripts();
    const catalogTemplate = readFileSync(CATALOG_EJS, 'utf8');
    const html = ejs.render(catalogTemplate, {
      ...assetTags,
      hasInviewPage,
      componentModules,
      libraryRevision: getWorkbenchRevision(undefined, componentModules),
      siteFontLinks,
      assetsDir: '../assets/',
      siteUrl: SITE_URL,
      devToken: getDevSessionToken()
    }, {
      filename: CATALOG_EJS
    });

    ensureDir(WORKBENCH_OUT_DIR);
    writeFileSync(resolve(WORKBENCH_OUT_DIR, 'index.html'), html, 'utf8');

    // 4b. Render inview.ejs -> inview.html (Dedicated Inview Motion Showcase & Guide)
    if (!hasInviewPage) rmSync(resolve(WORKBENCH_OUT_DIR, 'inview.html'), { force: true });
    if (hasInviewPage) {
      try {
        const inviewTemplate = readFileSync(INVIEW_EJS, 'utf8');
        const inviewHtml = ejs.render(inviewTemplate, {
          siteScriptTags: siteAssetTag('js/inview.js'),
          siteFontLinks,
          assetsDir: '../assets/',
          siteUrl: SITE_URL,
          devToken: getDevSessionToken()
        }, {
          filename: INVIEW_EJS
        });
        writeFileSync(resolve(WORKBENCH_OUT_DIR, 'inview.html'), inviewHtml, 'utf8');
      } catch (err) {
        console.error('[workbench] Error rendering inview.ejs:', err.message);
      }
    }

    // 5. Copy Workbench UI assets (catalog.css, catalog.js)
    if (existsSync(CATALOG_CSS)) {
      copyFileSync(CATALOG_CSS, resolve(WORKBENCH_OUT_DIR, 'catalog.css'));
    }
    if (existsSync(CATALOG_JS)) {
      copyFileSync(CATALOG_JS, resolve(WORKBENCH_OUT_DIR, 'catalog.js'));
    }

    // 5a. Copy Inview UI controller (inview.js)
    if (existsSync(INVIEW_JS)) {
      copyFileSync(INVIEW_JS, resolve(WORKBENCH_OUT_DIR, 'inview.js'));
    }

    // 5b. Component JS is written per file by prepareComponentScripts().

    const where = options.port ? `http://localhost:${options.port}/__workbench/` : '/__workbench/';
    console.log(`[workbench] ✓ Showcase ready: ${where} (${componentModules.length} modules)`);
  } catch (err) {
    console.error('[workbench] Error rendering catalog.ejs:', err.message);
    throw err;
  }

  // 6. Keep snippets synced
  try {
    syncSnippets({ quiet: true });
  } catch {}
}
