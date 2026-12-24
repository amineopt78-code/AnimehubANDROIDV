// قاعدة بيانات بسيطة في ملفات JSON (كتابة ذرية).
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';

export function createStore(dir) {
  mkdirSync(join(dir, 'translations'), { recursive: true });
  mkdirSync(join(dir, 'anime'), { recursive: true });
  // ملف تالف لا يمنع تشغيل الخادم: يُنقل جانباً للفحص.
  const read = file => {
    if (!existsSync(file)) return null;
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { console.error('ملف تالف: ' + file, error.message); renameSync(file, file + '.corrupt'); return null; }
  };
  const write = (file, value) => { writeFileSync(file + '.tmp', JSON.stringify(value)); renameSync(file + '.tmp', file); };
  const stateFile = join(dir, 'state.json');
  const backup = stateFile + '.bak';
  if (existsSync(stateFile)) try { JSON.parse(readFileSync(stateFile, 'utf8')); copyFileSync(stateFile, backup); } catch {}
  const data = read(stateFile) || read(backup) || { requests: {}, jobs: {}, paused: false, pausedReason: '' };
  const translationFile = key => join(dir, 'translations', key.replace(':', '-') + '.json');
  return {
    dir,
    data,
    // فشل الحفظ (ذاكرة ممتلئة مثلاً) يُسجل ولا يسقط الخادم.
    save: () => { try { write(stateFile, data); return true; } catch (error) { console.error('تعذر حفظ الحالة:', error.message); return false; } },
    hasTranslation: key => existsSync(translationFile(key)),
    getTranslation: key => read(translationFile(key)),
    putTranslation: (key, value) => write(translationFile(key), value),
    getAnime: id => read(join(dir, 'anime', id + '.json')),
    putAnime: (id, value) => write(join(dir, 'anime', id + '.json'), value),
    countAnime: () => readdirSync(join(dir, 'anime')).length
  };
}
