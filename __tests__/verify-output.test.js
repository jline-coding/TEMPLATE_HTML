import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { verifyOutput } from '../scripts/verify-output.js';
import { PROJECT_ROOT, safeRmDirSync } from '../scripts/tools/safety.js';

let out;
const write = (file, content = 'x') => {
  mkdirSync(dirname(resolve(out, file)), { recursive: true });
  writeFileSync(resolve(out, file), content);
};
const page = (body = '') => `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="./assets/css/common.css">
<link rel="preconnect" href="https://fonts.googleapis.com">
<script src="./assets/js/common.js" defer></script>
</head><body>${body}</body></html>`;

beforeEach(() => {
  out = mkdtempSync(resolve(PROJECT_ROOT, 'test-sandbox-verify-output-'));
  write('assets/css/common.css', 'body{}');
  write('assets/js/common.js', 'void 0;');
});
afterEach(() => safeRmDirSync(out, PROJECT_ROOT));

describe('build output check before deploy', () => {
  it('passes a complete site, ignoring external URLs, anchors, folders and PHP code', () => {
    write('index.html', page('<a href="#top">top</a><a href="about/">about</a><a href="mailto:a@b.c">m</a><img src="//cdn.example/x.png">'));
    write('about/index.php', page().replaceAll('./assets', '../assets') + "<img src=\"<?php echo $dir; ?>logo.png\">");
    expect(verifyOutput(out)).toEqual({ errors: [], warnings: [] });
  });

  it('fails when the output folder is missing or has no page', () => {
    expect(verifyOutput(resolve(out, 'missing')).errors[0]).toMatch(/does not exist/);
    expect(verifyOutput(out).errors).toContain('The output folder has no page (.html or .php).');
  });

  it('fails when secrets or tooling are in the output', () => {
    write('index.html', page());
    write('.env', 'PASS=1');
    write('__workbench/index.html', '');
    write('node_modules/x/index.js', '');
    write('keys/server.pem', '');
    const { errors } = verifyOutput(out);
    expect(errors).toEqual(expect.arrayContaining([
      'Secret file must not be deployed: .env',
      'Must not be deployed: __workbench/',
      'Must not be deployed: node_modules/',
      'Secret file must not be deployed: keys/server.pem'
    ]));
    expect(errors).toHaveLength(4);
  });

  it('fails when a page loads a missing stylesheet or script, and only warns for other files', () => {
    write('index.html', page('<img src="./assets/images/missing.png">') + '<link rel="stylesheet" href="./assets/css/top.css?v=1"><script src="/assets/js/top.js"></script>');
    const { errors, warnings } = verifyOutput(out);
    expect(errors).toEqual([
      'index.html loads a missing file: ./assets/css/top.css',
      'index.html loads a missing file: /assets/js/top.js'
    ]);
    expect(warnings).toEqual(['index.html loads a missing file: ./assets/images/missing.png']);
  });

  it('only warns for source files outside vendor and for empty CSS or JS', () => {
    write('index.html', page());
    write('assets/scss/_x.scss');
    write('assets/vendor/slick/slick.scss');
    write('assets/css/empty.css', '');
    const { errors, warnings } = verifyOutput(out);
    expect(errors).toEqual([]);
    expect(warnings.sort()).toEqual(['Empty file: assets/css/empty.css', 'Source file in the output: assets/scss/_x.scss']);
  });
});
