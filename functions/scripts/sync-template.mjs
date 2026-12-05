import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDistHtml = path.resolve(__dirname, '../../dist/index.html');
const targetDir = path.resolve(__dirname, '../template');
const targetHtml = path.join(targetDir, 'index.html');

if (!fs.existsSync(rootDistHtml)) {
  console.error(
    `Missing ${rootDistHtml}. Run "npm run build" in the repository root first before building functions.`
  );
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });
fs.copyFileSync(rootDistHtml, targetHtml);
console.log(`Synced ${rootDistHtml} -> ${targetHtml}`);

