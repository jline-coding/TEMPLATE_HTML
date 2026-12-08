/**
 * scripts/tools/install-extension.js
 * Installs the JLINE Workbench Tools Extension locally into Antigravity IDE, VS Code, Cursor
 */

import { writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync } from 'fs';
import { resolve, dirname } from 'path';
import { homedir } from 'os';
import { execSync } from 'child_process';
import { ROOT } from './config.js';

const pkgJson = {
  name: "jline-workbench-tools",
  displayName: "JLINE Workbench Tools",
  description: "Export & Import components directly to/from Workbench Showroom via Right-Click, Alt+W or Alt+I",
  version: "1.1.0",
  publisher: "jline",
  engines: {
    vscode: "^1.70.0"
  },
  categories: [
    "Other"
  ],
  activationEvents: [
    "*"
  ],
  main: "./extension.js",
  contributes: {
    commands: [
      {
        command: "jline.exportToWorkbench",
        title: "⚡ Export Component to Workbench",
        category: "Workbench"
      },
      {
        command: "jline.importFromWorkbench",
        title: "⚡ Import Component from Workbench",
        category: "Workbench"
      }
    ],
    menus: {
      "editor/context": [
        {
          "command": "jline.exportToWorkbench",
          "group": "1_modification@1",
          "when": "editorTextFocus"
        },
        {
          "command": "jline.importFromWorkbench",
          "group": "1_modification@2",
          "when": "editorTextFocus"
        }
      ]
    },
    keybindings: [
      {
        "command": "jline.exportToWorkbench",
        "key": "alt+w",
        "mac": "alt+w",
        "when": "editorTextFocus"
      },
      {
        "command": "jline.importFromWorkbench",
        "key": "alt+i",
        "mac": "alt+i",
        "when": "editorTextFocus"
      }
    ]
  }
};

const extensionCode = `/**
 * JLINE Workbench Tools Extension
 * Contributes Right-Click Context Menu & Shortcuts:
 * - '⚡ Export Component to Workbench' (Alt+W)
 * - '⚡ Import Component from Workbench' (Alt+I)
 */

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');

function activate(context) {
  // 1. EXPORT TO WORKBENCH (Alt+W)
  let exportDisposable = vscode.commands.registerCommand('jline.exportToWorkbench', async function () {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('No file is open in the editor!');
      return;
    }

    const document = editor.document;
    const selection = editor.selection;
    const selectedText = document.getText(selection);

    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      vscode.window.showWarningMessage('Please open the project folder as a workspace!');
      return;
    }
    const rootPath = workspaceFolders[0].uri.fsPath;
    const scriptPath = path.join(rootPath, 'scripts', 'export-selection.js');

    if (!fs.existsSync(scriptPath)) {
      vscode.window.showErrorMessage(\`Export script not found: \${scriptPath}\`);
      return;
    }

    const vscodeDir = path.join(rootPath, '.vscode');
    if (!fs.existsSync(vscodeDir)) {
      try { fs.mkdirSync(vscodeDir, { recursive: true }); } catch (e) {}
    }
    const tempFile = path.join(vscodeDir, '.temp-selection.html');

    const filePath = document.uri.fsPath;
    const lineNumber = selection.active.line + 1;

    if (selectedText && selectedText.trim().length > 0) {
      fs.writeFileSync(tempFile, selectedText, 'utf8');
    } else {
      if (fs.existsSync(tempFile)) {
        try { fs.unlinkSync(tempFile); } catch (e) {}
      }
    }

    vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "⚡ Exporting component to Workbench Showroom...",
      cancellable: false
    }, async () => {
      return new Promise((resolve) => {
        const cmd = \`node "\${scriptPath}" "\${filePath}" "\${lineNumber}"\`;
        exec(cmd, { cwd: rootPath }, (error, stdout, stderr) => {
          if (fs.existsSync(tempFile)) {
            try { fs.unlinkSync(tempFile); } catch (e) {}
          }

          if (error) {
            vscode.window.showErrorMessage(\`Component export failed: \${stderr || error.message}\`);
            resolve();
            return;
          }

          const match = stdout.match(/ĐÃ ĐƯA COMPONENT "([^"]+)" VÀO WORKBENCH/i);
          if (match) {
            const compName = match[1].toLowerCase();
            const action = "Open Showroom (Browser)";
            vscode.window.showInformationMessage(
              \`✓ Component "\${compName}" added to Workbench Showroom!\`,
              action
            ).then(selected => {
              if (selected === action) {
                vscode.env.openExternal(vscode.Uri.parse(\`http://localhost:8686/__workbench/#sec-\${compName}\`));
              }
            });
          } else if (stdout.includes('Không tìm thấy')) {
            vscode.window.showWarningMessage('No valid component HTML block (c-* or l-*) found. Please select the block again!');
          } else {
            vscode.window.showInformationMessage(\`Done: \${stdout.trim().split('\\n').pop()}\`);
          }
          resolve();
        });
      });
    });
  });

  // 2. IMPORT FROM WORKBENCH (Alt+I)
  let importDisposable = vscode.commands.registerCommand('jline.importFromWorkbench', async function () {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('No file is open in the editor!');
      return;
    }

    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      vscode.window.showWarningMessage('Please open the project folder as a workspace!');
      return;
    }
    const rootPath = workspaceFolders[0].uri.fsPath;
    const snippetsPath = path.join(rootPath, '.vscode', 'jline-components.code-snippets');
    const wbCompDir = path.join(rootPath, 'workbench', 'components');

    let items = [];
    if (fs.existsSync(snippetsPath)) {
      try {
        const snippets = JSON.parse(fs.readFileSync(snippetsPath, 'utf8'));
        items = Object.keys(snippets).map(key => {
          const item = snippets[key];
          return {
            label: item.prefix || key,
            description: key,
            detail: item.description || '',
            body: Array.isArray(item.body) ? item.body.join('\\n') : item.body
          };
        });
      } catch (e) {}
    }

    if (items.length === 0 && fs.existsSync(wbCompDir)) {
      try {
        const files = fs.readdirSync(wbCompDir).filter(f => f.endsWith('.ejs'));
        items = files.map(f => {
          const name = f.replace(/^_/, '').replace(/\\.ejs$/, '');
          return {
            label: \`c-\${name}\`,
            description: f,
            detail: \`Component \${name}\`,
            body: fs.readFileSync(path.join(wbCompDir, f), 'utf8')
          };
        });
      } catch (e) {}
    }

    if (items.length === 0) {
      vscode.window.showWarningMessage('No components found in the Workbench showroom or snippets file!');
      return;
    }

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: '🔍 Pick a Workbench component to insert at the cursor (or type to search)...',
      matchOnDescription: true,
      matchOnDetail: true
    });

    if (selected) {
      await editor.insertSnippet(new vscode.SnippetString(selected.body));
      vscode.window.showInformationMessage(\`✓ Inserted component "\${selected.label}" into the code!\`);
    }
  });

  context.subscriptions.push(exportDisposable);
  context.subscriptions.push(importDisposable);
}

function deactivate() {}

module.exports = {
  activate,
  deactivate
};
`;

export function installExtension(options = {}) {
  const { quiet = false } = options;
  const extDir = resolve(ROOT, '.vscode/extension');
  if (!existsSync(extDir)) {
    mkdirSync(extDir, { recursive: true });
  }

  // Remove old vsix if any
  try {
    const oldVsix = readdirSync(extDir).filter(f => f.endsWith('.vsix'));
    oldVsix.forEach(f => unlinkSync(resolve(extDir, f)));
  } catch {}

  writeFileSync(resolve(extDir, 'package.json'), JSON.stringify(pkgJson, null, 2), 'utf8');
  writeFileSync(resolve(extDir, 'extension.js'), extensionCode, 'utf8');
  writeFileSync(resolve(extDir, 'README.md'), '# JLINE Workbench Tools\n', 'utf8');

  const vsixFile = resolve(extDir, `jline-workbench-tools-${pkgJson.version}.vsix`);
  try {
    execSync('npx @vscode/vsce package --no-git-tag-version --allow-missing-repository', {
      cwd: extDir,
      stdio: 'ignore'
    });
  } catch {}

  // 1. Try installing officially via IDE CLIs (antigravity-ide, code, cursor, code-insiders)
  const clis = ['antigravity-ide', 'code', 'cursor', 'code-insiders'];
  const installedClis = [];
  if (existsSync(vsixFile)) {
    for (const cli of clis) {
      try {
        execSync(`${cli} --install-extension "${vsixFile}" --force`, {
          stdio: 'ignore'
        });
        installedClis.push(cli);
      } catch {}
    }
  }

  if (installedClis.length > 0 && !quiet) {
    console.log(`[Extension Installer] ✓ Installed extension "jline.jline-workbench-tools" in: ${installedClis.join(', ')}`);
  }

  // 2. Direct directory fallback into all known IDE extension directories
  const targetDirs = [
    resolve(homedir(), '.antigravity-ide/extensions', `jline.jline-workbench-tools-${pkgJson.version}`),
    resolve(homedir(), '.vscode/extensions', `jline.jline-workbench-tools-${pkgJson.version}`),
    resolve(homedir(), '.cursor/extensions', `jline.jline-workbench-tools-${pkgJson.version}`)
  ];

  for (const targetDir of targetDirs) {
    const parentDir = dirname(targetDir);
    if (existsSync(parentDir)) {
      try {
        if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
        writeFileSync(resolve(targetDir, 'package.json'), JSON.stringify(pkgJson, null, 2), 'utf8');
        writeFileSync(resolve(targetDir, 'extension.js'), extensionCode, 'utf8');
      } catch {}
    }
  }

  return true;
}

if (process.argv[1] && process.argv[1].endsWith('install-extension.js')) {
  installExtension();
}
