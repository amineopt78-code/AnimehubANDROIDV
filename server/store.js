// قاعدة بيانات بسيطة في ملفات JSON (كتابة ذرية).
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function createStore(dir) {
  mkdirSync(join(dir, 'translations'), { recursive: true });
  mkdirSync(join(dir, 'anime'), { recursive: true });
  const read = file => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const write = (file, value) => { writeFileSync(file + '.tmp', JSON.stringify(value)); renameSync(file + '.tmp', file); };
  const stateFile = join(dir, 'state.json');
  const data = read(stateFile) || { requests: {}, jobs: {}, paused: false, pausedReason: '' };
  const translationFile = key => join(dir, 'translations', key.replace(':', '-') + '.json');
  return {
    dir,
    data,
    save: () => write(stateFile, data),
    hasTranslation: key => existsSync(translationFile(key)),
    getTranslation: key => read(translationFile(key)),
    putTranslation: (key, value) => write(translationFile(key), value),
    getAnime: id => read(join(dir, 'anime', id + '.json')),
    putAnime: (id, value) => write(join(dir, 'anime', id + '.json'), value),
    countAnime: () => readdirSync(join(dir, 'anime')).length
  };
}
