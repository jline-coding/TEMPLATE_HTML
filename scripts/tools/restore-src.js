import { existsSync, cpSync, rmSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import readline from 'readline';
import { listSrcBackups } from '../git-hooks/backup-helper.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');
const SRC_DIR = resolve(ROOT, 'src');

async function main() {
  console.log('\n==============================================================');
  console.log('  🛡️ JLINE SOURCE RESTORE TOOL — Restore src/ source code');
  console.log('==============================================================\n');

  const backups = listSrcBackups();

  if (backups.length === 0) {
    console.log('❌ No automatic backups found in .git/src_backups/ yet\n');
    process.exit(0);
  }

  console.log(`Found ${backups.length} recent backups:\n`);
  backups.forEach((b, idx) => {
    const formatted = b.date.toLocaleString('vi-VN');
    console.log(`  [${idx + 1}] ${b.name} (${formatted})`);
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  rl.question('\n👉 Enter the number of the backup to restore [1-' + backups.length + '] (or press q to quit): ', (ans) => {
    rl.close();

    const trimmed = (ans || '').trim().toLowerCase();
    if (!trimmed || trimmed === 'q') {
      console.log('\nRestore cancelled.\n');
      process.exit(0);
    }

    const index = parseInt(trimmed, 10) - 1;
    if (isNaN(index) || index < 0 || index >= backups.length) {
      console.error('\n❌ Invalid number!\n');
      process.exit(1);
    }

    const selected = backups[index];
    console.log(`\n⏳ Restoring src/ from: ${selected.name}...`);

    try {
      if (existsSync(SRC_DIR)) {
        rmSync(SRC_DIR, { recursive: true, force: true });
      }
      cpSync(selected.path, SRC_DIR, { recursive: true });
      console.log('✅ src/ RESTORED SUCCESSFULLY!\n');
    } catch (err) {
      console.error('❌ Restore failed:', err.message, '\n');
      process.exit(1);
    }
  });
}

main();
