import { spawnSync } from 'node:child_process';
import { unlinkSync, writeFileSync } from 'node:fs';

const secretPath = new URL('../functions/.secret.local', import.meta.url);
writeFileSync(secretPath, 'SMTP_PASSWORD=emulator-only-unused-password\n', { flag: 'wx' });
try {
  const result = spawnSync(process.execPath, [
    'node_modules/c8/bin/c8.js',
    '--clean=false', '--reporter=lcov', '--reporter=text', '--reports-dir=coverage',
    'npx', '--yes', 'firebase-tools@15.33.0', 'emulators:exec',
    '--only', 'auth,firestore,functions', '--project', 'demo-makhanax',
    'node --import tsx scripts/backend-security.test.mjs && node --import tsx scripts/firestore-orders.test.mjs && node --import tsx scripts/reference-number.test.mjs',
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  unlinkSync(secretPath);
}
