// ينسخ ملفات libass (العامل وWASM) إلى public لتدخل ضمن APK.
import { cpSync, mkdirSync, readdirSync, existsSync } from 'node:fs';

const from = 'node_modules/libass-wasm/dist/js';
const to = 'public/libass';
mkdirSync(to, { recursive: true });
for (const file of readdirSync(from)) cpSync(`${from}/${file}`, `${to}/${file}`);
for (const file of ['subtitles-octopus.js', 'subtitles-octopus-worker.js', 'subtitles-octopus-worker.wasm']) {
  if (!existsSync(`${to}/${file}`)) throw new Error('ملف libass مفقود: ' + file);
}
