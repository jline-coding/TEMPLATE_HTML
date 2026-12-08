#!/usr/bin/env node
/**
 * Mailform Pro deploy policy shared by the SSH and FTP deploy scripts.
 *
 * - Runtime data (form logs, counters, tokens, uploads) lives in mailformpro/data/ and
 *   iplogs/*.dat.cgi on the server. Deploys must never delete or overwrite it.
 * - CGI scripts must use LF line endings, otherwise the server answers 500.
 * - Permissions follow the Mailform Pro install guide. "standard" suits hosts that run
 *   CGI as the web server user; "suexec" suits hosts that run CGI as the file owner.
 *
 * CLI (used by deploy-ssh.sh / deploy-rsync.sh):
 *   node mailformpro.cjs normalize <dir>        Convert CRLF to LF in *.cgi / *.pl files
 *   node mailformpro.cjs plan <dir> [mode]      Print "<octal> <relative path>" lines
 *   node mailformpro.cjs interpreters <dir>     Print the interpreter path of each CGI script
 */
const fs = require('fs');
const path = require('path');

const MODES = {
  standard: { dir: '755', cgi: '755', config: '644', dataDir: '777', dataFile: '666' },
  suexec: { dir: '705', cgi: '705', config: '604', dataDir: '705', dataFile: '604' },
};

/** True for server-side runtime data that a deploy must not delete or overwrite. */
function isRuntimeData(relPath) {
  const rel = String(relPath).replace(/\\/g, '/');
  return /(^|\/)mailformpro\/data(\/|$)/.test(rel) || /(^|\/)iplogs\/[^/]*\.dat\.cgi$/.test(rel);
}

function walk(dir, onEntry, base = dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'wp-admin' || entry.name === 'wp-includes') continue;
      onEntry(rel, true);
      walk(full, onEntry, base);
    } else {
      onEntry(rel, false);
    }
  }
}

/** Converts CRLF to LF in CGI and Perl scripts below dir. Returns the converted paths. */
function normalizeLineEndings(dir) {
  const changed = [];
  walk(dir, (rel, isDir) => {
    if (isDir || !/\.(cgi|pl)$/i.test(rel)) return;
    const file = path.join(dir, rel);
    const buffer = fs.readFileSync(file);
    if (!buffer.includes(13)) return;
    fs.writeFileSync(file, buffer.toString('latin1').replace(/\r\n?/g, '\n'), 'latin1');
    changed.push(rel);
  });
  return changed;
}

/** Returns [{ rel, mode }] for every Mailform Pro path found locally below dir. */
function permissionPlan(dir, modeName = 'standard') {
  const mode = MODES[modeName];
  if (!mode) throw new Error(`Unknown mailformpro_permissions "${modeName}". Use "standard" or "suexec".`);
  const plan = [];
  walk(dir, (rel, isDir) => {
    const parts = rel.split('/');
    const name = parts[parts.length - 1];
    const parent = parts[parts.length - 2];
    if (isDir && name === 'mailformpro') plan.push({ rel, mode: mode.dir });
    else if (isDir && name === 'iplogs') plan.push({ rel, mode: mode.dir });
    else if (isDir && /(^|\/)mailformpro\/data(\/|$)/.test(rel)) plan.push({ rel, mode: mode.dataDir });
    else if (!isDir && /(^|\/)mailformpro\/data\//.test(rel)) plan.push({ rel, mode: mode.dataFile });
    else if (!isDir && parent === 'mailformpro' && name === 'mailformpro.cgi') plan.push({ rel, mode: mode.cgi });
    else if (!isDir && parent === 'mailformpro' && name === 'config.cgi') plan.push({ rel, mode: mode.config });
    else if (!isDir && parent === 'iplogs' && name === 'iplogs.cgi') plan.push({ rel, mode: mode.cgi });
    else if (!isDir && parent === 'iplogs' && /\.dat\.cgi$/.test(name)) plan.push({ rel, mode: mode.dataFile });
  });
  return plan;
}

/** Returns [{ rel, interpreter }] for the CGI entry points that the server executes. */
function interpreters(dir) {
  const found = [];
  walk(dir, (rel, isDir) => {
    if (isDir || !/(^|\/)(mailformpro\/mailformpro|iplogs\/iplogs)\.cgi$/.test(rel)) return;
    const first = fs.readFileSync(path.join(dir, rel), 'latin1').split('\n', 1)[0];
    const match = first.match(/^#!\s*(\S+)/);
    if (match) found.push({ rel, interpreter: match[1] });
  });
  return found;
}

module.exports = { MODES, isRuntimeData, normalizeLineEndings, permissionPlan, interpreters };

if (require.main === module) {
  const [command, dir, modeName] = process.argv.slice(2);
  if (!dir) {
    console.error('Usage: mailformpro.cjs <normalize|plan|interpreters> <dir> [standard|suexec]');
    process.exit(2);
  }
  if (command === 'normalize') {
    for (const rel of normalizeLineEndings(dir)) console.log(rel);
  } else if (command === 'plan') {
    for (const { rel, mode } of permissionPlan(dir, modeName || 'standard')) console.log(`${mode} ${rel}`);
  } else if (command === 'interpreters') {
    for (const { rel, interpreter } of interpreters(dir)) console.log(`${interpreter} ${rel}`);
  } else {
    console.error(`Unknown command "${command}".`);
    process.exit(2);
  }
}
