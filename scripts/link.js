import { resolve, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, symlinkSync, unlinkSync, rmdirSync, readlinkSync, lstatSync } from 'fs';
import { platform } from 'os';
import { execSync } from 'child_process';

import { DIST, SOURCE_FOLDER } from './tools/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');
const SRC_DIR = DIST;

let WEB_ROOT = '';

try {
  const envPath = resolve(ROOT, '.env');
  if (existsSync(envPath)) {
    const envContent = readFileSync(envPath, 'utf8');
    const lines = envContent.split('\n');
    lines.forEach(line => {
      const parts = line.split('=');
      if (parts.length >= 2) {
        const key = parts[0].trim();
        const value = parts.slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
        if (key === 'WEB_ROOT') WEB_ROOT = value;
      }
    });
  }
} catch (e) {
  console.error('❌ Error: could not read the .env file', e);
}

console.log('\n╔════════════════════════════════════════╗');
console.log('║        Create Symlink / Junction       ║');
console.log('╚════════════════════════════════════════╝\n');

if (!WEB_ROOT) {
  console.error('❌ Error: WEB_ROOT is not set in .env');
  console.log('Please add WEB_ROOT to .env (e.g. WEB_ROOT=D:\\laragon\\www)');
  process.exit(1);
}

if (!existsSync(WEB_ROOT)) {
  console.error(`❌ Error: WEB_ROOT folder '${WEB_ROOT}' does not exist on this computer.`);
  console.log('Check your XAMPP, Laragon, MAMP or Valet path.');
  process.exit(1);
}

if (!existsSync(SRC_DIR)) {
  console.error(`❌ Error: code folder '${SRC_DIR}' does not exist.`);
  console.log(`Run "npm run build" or "npm run dev" first to create the ${SOURCE_FOLDER} folder.`);
  process.exit(1);
}

// Read project_dir from deploy-config.json (fallback to folder name)
let projectName = basename(ROOT);
try {
  const configPath = resolve(ROOT, 'deploy-config.json');
  if (existsSync(configPath)) {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    if (config.project_dir) {
      projectName = config.project_dir;
    }
  }
} catch { /* fallback to folder name */ }

const targetPath = resolve(WEB_ROOT, projectName);

console.log(`🔗 Linking source folder '${projectName}'...`);
console.log(`👉 Source (from): ${SRC_DIR}`);
console.log(`👉 Target (to): ${targetPath}\n`);

// Remove existing target safely if it's a symlink or junction
if (existsSync(targetPath)) {
  let isLink = false;
  try {
    readlinkSync(targetPath);
    isLink = true;
  } catch(e) { /* ignores */ }
  
  if (isLink) {
    try {
      unlinkSync(targetPath); // For symlinks
    } catch {
      try { rmdirSync(targetPath); } catch {} // For junctions on Windows
    }
    console.log(`♻️  Removed the old symlink.`);
  } else {
    const stat = existsSync(targetPath) ? lstatSync(targetPath) : null;
    if (stat && (stat.isSymbolicLink() || stat.isDirectory())) {
      // Junction logic trick
       console.error(`❌ Error: '${targetPath}' already exists and is a real folder (not a symlink).`);
       console.error('Delete or rename it manually to avoid data loss, then run the command again.');
       process.exit(1);
    }
  }
}

try {
  const osPlatform = platform();
  if (osPlatform === 'win32') {
    // try to create junction on Windows
    symlinkSync(SRC_DIR, targetPath, 'junction');
  } else {
    // create dir symlink on mac/linux
    symlinkSync(SRC_DIR, targetPath, 'dir');
  }
  console.log(`✅ Done! You can now open the project from your local server folder.`);
} catch (error) {
  console.error('\n❌ Could not create the symlink automatically.');
  
  const osPlatform = platform();
  if (osPlatform === 'win32') {
    console.log('⚠️ Could not create the Junction link.');
    console.log('👉 Open CMD/PowerShell as Administrator (Run as Administrator) and run:');
    console.log('   npm run link');
  } else {
    console.log('\n⚠️ Mac / Linux needs sudo (administrator) rights to create a symlink in a system folder.');
    console.log('👉 Run the command below:');
    console.log('   sudo npm run link');
  }
  process.exit(1);
}
