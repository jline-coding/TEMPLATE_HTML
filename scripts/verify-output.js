/**
 * scripts/verify-output.js
 * Checks the built output folder (deploy-config.json "source_folder") right before a deploy.
 *
 * Errors (block the deploy) are limited to cases that are certainly broken or unsafe:
 *   - the output folder is missing or has no page
 *   - secrets or tooling are inside it: .env files, private keys, __workbench, node_modules, .git
 *   - a page loads a local stylesheet or script that does not exist (the site would be unstyled or broken)
 * Everything else that only might be wrong is a warning (printed, never blocking):
 *   - other missing local files (images, icons, links to files)
 *   - source files outside vendor/ (.scss, .ejs, .map), empty CSS or JS files
 *
 * The checks only read the output folder, so they do not depend on how src/ is organised.
 * Usage: node scripts/verify-output.js [folder]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { dirname, extname, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_DIRS = new Set(['__workbench', 'node_modules', '.git']);
const SECRET_FILE = /^(\.env(\..*)?|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key)$/i;
const SOURCE_EXTS = new Set(['.scss', '.sass', '.ejs', '.map']);
const PAGE_EXTS = new Set(['.html', '.htm', '.php']);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push({ path: full, dir: true });
      walk(full, out);
    } else {
      out.push({ path: full, dir: false });
    }
  }
  return out;
}

/** A reference to a file inside the output, or null for external URLs, anchors and server-side code. */
function localTarget(ref, pageDir, outDir) {
  const value = ref.trim();
  if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return null; // http:, mailto:, data:, //cdn, #anchor
  if (/<\?|<%|\{\{|\$\{/.test(value)) return null; // PHP or template code
  const clean = value.split(/[?#]/)[0];
  if (!clean || clean.endsWith('/')) return null; // folder URL: served by the web server
  const base = clean.startsWith('/') ? outDir : pageDir;
  const target = resolve(base, clean.replace(/^\/+/, ''));
  return { clean, target };
}

export function verifyOutput(outDir) {
  const errors = [];
  const warnings = [];
  const rel = (p) => relative(outDir, p).split(sep).join('/');

  if (!existsSync(outDir) || !statSync(outDir).isDirectory()) {
    errors.push(`The output folder does not exist: ${outDir}. Run the build first.`);
    return { errors, warnings };
  }

  const entries = walk(outDir);
  const files = entries.filter((e) => !e.dir).map((e) => e.path);
  const pages = files.filter((f) => PAGE_EXTS.has(extname(f).toLowerCase()));

  if (pages.length === 0) errors.push('The output folder has no page (.html or .php).');

  for (const { path, dir } of entries) {
    const parts = rel(path).split('/');
    const name = parts[parts.length - 1];
    if (dir) {
      if (FORBIDDEN_DIRS.has(name)) errors.push(`Must not be deployed: ${rel(path)}/`);
      continue;
    }
    if (parts.some((p) => FORBIDDEN_DIRS.has(p))) continue; // already reported with its folder
    if (SECRET_FILE.test(name)) errors.push(`Secret file must not be deployed: ${rel(path)}`);
    const ext = extname(name).toLowerCase();
    if (SOURCE_EXTS.has(ext) && !parts.includes('vendor')) warnings.push(`Source file in the output: ${rel(path)}`);
    if ((ext === '.css' || ext === '.js') && statSync(path).size === 0) warnings.push(`Empty file: ${rel(path)}`);
  }

  for (const page of pages) {
    const html = readFileSync(page, 'utf8');
    const pageDir = dirname(page);
    const seen = new Set();
    for (const [tag] of html.matchAll(/<(?:link|script|img|source|a)\b[^>]*>/gi)) {
      const attr = tag.match(/\b(?:href|src)\s*=\s*(["'])(.*?)\1/i);
      if (!attr) continue;
      const found = localTarget(attr[2], pageDir, outDir);
      if (!found || seen.has(found.target)) continue;
      seen.add(found.target);
      if (existsSync(found.target)) continue;
      const isStylesheet = /^<link\b/i.test(tag) && /\brel\s*=\s*["']?stylesheet/i.test(tag);
      const isScript = /^<script\b/i.test(tag);
      const message = `${rel(page)} loads a missing file: ${found.clean}`;
      if (isStylesheet || isScript) errors.push(message);
      else warnings.push(message);
    }
  }

  return { errors, warnings };
}

function readSourceFolder() {
  try {
    const config = JSON.parse(readFileSync(resolve(ROOT, 'deploy-config.json'), 'utf8'));
    return config.source_folder || 'public';
  } catch {
    return 'public';
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = resolve(ROOT, process.argv[2] || readSourceFolder());
  const { errors, warnings } = verifyOutput(outDir);
  const inCi = process.env.GITHUB_ACTIONS === 'true';
  for (const w of warnings) console.log(inCi ? `::warning::${w}` : `⚠️  ${w}`);
  for (const e of errors) console.log(inCi ? `::error::${e}` : `❌ ${e}`);
  if (errors.length) {
    console.log(`\n❌ Build output check failed (${errors.length} error(s)). Nothing was deployed.`);
    process.exit(1);
  }
  console.log(`✅ Build output check passed: ${relative(ROOT, outDir) || '.'}/${warnings.length ? ` (${warnings.length} warning(s))` : ''}`);
}
