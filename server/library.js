// مكتبة الترجمات المركزية: فحص الملفات، المعاينة، الاستيراد، والإدارة.
import { createHash, randomUUID } from 'node:crypto';
import { decodeSubtitle } from '../AnimeHub-Android/src/subtitle-format.js';
import { parseCues } from '../AnimeHub-Android/src/translate.js';
import { readZip, SUBTITLE_NAME, LIMITS } from './zip.js';
import { parseFileName, seasonFromText } from './filename.js';
import { jobKey } from './queue.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (value, max) => String(value || '').trim().slice(0, max);
export const contentHash = content => createHash('sha256').update(content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()).digest('hex');

/** يرمي خطأ واضحاً إن لم يكن الملف ترجمة عربية سليمة. */
export function inspectSubtitle(bytes) {
  if (!bytes.length) throw fail(400, 'ملف فارغ');
  if (bytes.length > LIMITS.fileBytes) throw fail(413, 'الحد الأقصى للملف 8 ميغابايت');
  let content, parsed;
  try { content = decodeSubtitle(bytes); } catch { throw fail(400, 'تعذر قراءة ترميز ملف الترجمة'); }
  if (content.includes('\0') || /^\uFEFF?\s*(<!doctype|<html|\{")/i.test(content)) throw fail(400, 'الملف تالف أو ليس ملف ترجمة');
  try { parsed = parseCues(content); } catch (error) { throw fail(400, error.message); }
  const timed = parsed.format === 'ass' ? /^Dialogue:[^,]*,\d+:\d{2}:\d{2}[.:]\d{1,3},\d+:\d{2}:\d{2}/m : /\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*(\d+:)?\d{2}:\d{2}/;
  if (!parsed.cues.length || !timed.test(content)) throw fail(400, 'ملف الترجمة لا يحتوي أسطراً بتوقيت صالح');
  const arabic = parsed.cues.filter(cue => /[\u0600-\u06ff]/.test(cue.text));
  const letters = (arabic.map(cue => cue.text).join(' ').match(/[\u0600-\u06ff]/g) || []).length;
  if (letters < 5 || arabic.length < Math.max(1, Math.ceil(parsed.cues.length * 0.1))) throw fail(400, 'لم يتم التأكد من أن الملف يحتوي على ترجمة عربية');
  return { content, format: parsed.format, cues: parsed.cues.length, sha256: contentHash(content), sample: arabic.slice(0, 3).map(cue => cue.text.replace(/⟦\d+⟧/g, '').slice(0, 120)) };
}

export function createLibrary(store, { animeInfo = async () => null, ttlMs = 30 * 60000 } = {}) {
  const batches = new Map();
  const data = store.data;

  function save(anilistId, episode, file, meta) {
    const key = jobKey(anilistId, episode);
    store.putTranslation(key, {
      format: file.format, content: file.content, sha256: file.sha256, origin: 'archive',
      provider: text(meta.provider, 80) || 'Archive', translator: text(meta.translator, 80), release: text(meta.release, 80),
      title: text(meta.title, 200), sourceFile: text(meta.sourceFile, 240), importedAt: new Date().toISOString()
    });
    if (data.jobs[key]) Object.assign(data.jobs[key], { status: 'completed', progress: 100, note: 'من المكتبة', error: '' });
    store.save();
  }

  const sameContent = sha256 => store.listTranslations().filter(item => item.sha256 === sha256).map(item => item.key);

  /** استيراد ملف واحد برقم حلقة حدده المدير صراحةً. */
  function importOne({ anilistId, episode, bytes, replace = false, allowDuplicate = false, ...meta }) {
    const file = inspectSubtitle(bytes);
    const key = jobKey(anilistId, episode);
    const existing = store.getTranslation(key);
    if (existing && contentHash(existing.content) === file.sha256) return { added: false, skipped: true, duplicate: true, reason: 'الملف نفسه محفوظ لهذه الحلقة', episode };
    // الترجمة الآلية أو المجلوبة من مزود يحل محلها الملف المرفوع يدوياً.
    if (existing?.origin === 'archive' && !replace) return { added: false, skipped: true, reason: 'توجد ترجمة محفوظة لهذه الحلقة', episode };
    const twin = sameContent(file.sha256).find(other => other !== key);
    if (twin && !allowDuplicate) return { added: false, skipped: true, duplicate: true, reason: 'المحتوى نفسه مربوط بـ ' + twin, episode };
    save(anilistId, episode, file, meta);
    return { added: true, skipped: false, replaced: Boolean(existing), episode, format: file.format, cues: file.cues };
  }

  function expire() {
    for (const [token, batch] of batches) if (Date.now() - batch.at > ttlMs) batches.delete(token);
  }

  /** يفحص ZIP أو ملفاً واحداً ويعيد معاينة. لا يحفظ شيئاً. */
  async function stage({ anilistId, fileName, bytes }) {
    expire();
    const name = text(fileName, 240);
    let found;
    if (/\.zip$/i.test(name)) found = readZip(bytes);
    else if (SUBTITLE_NAME.test(name)) found = { files: [{ name, read: () => bytes }], ignored: 0, rejected: [] };
    else throw fail(400, 'الصيغ المدعومة: ZIP وASS وSSA وSRT وVTT (فك RAR و7z أولاً)');
    const info = await animeInfo(anilistId).catch(() => null);
    const titleSeason = info ? (info.names || [info.title]).map(seasonFromText).find(Boolean) || 1 : 0;
    const total = Number(info?.episodes) || 0;
    const seen = new Map();
    const items = found.files.map((entry, id) => {
      const parsed = parseFileName(entry.name);
      const item = { id, name: entry.name, episode: parsed.episode, season: parsed.season, translator: parsed.translator, series: parsed.series, status: 'ready', reasons: [] };
      let file;
      try { file = inspectSubtitle(entry.read()); }
      catch (error) { return { ...item, status: 'rejected', reasons: [error.message] }; }
      Object.assign(item, { sha256: file.sha256, sample: file.sample, format: file.format, cues: file.cues });
      if (seen.has(file.sha256)) return { ...item, status: 'duplicate', reasons: ['نسخة مطابقة لـ ' + seen.get(file.sha256)] };
      seen.set(file.sha256, entry.name);
      if (parsed.episode === null) item.reasons.push('لم يُعرف رقم الحلقة');
      else if (parsed.confidence !== 'sure') item.reasons.push('رقم الحلقة غير مؤكد');
      if (parsed.special) item.reasons.push('حلقة خاصة أو OVA أو فيلم: تأكد أنك اخترت المدخل الصحيح في AniList');
      if (parsed.season && parsed.season !== (titleSeason || 1)) item.reasons.push(`اسم الملف يشير إلى الموسم ${parsed.season} والمختار ليس كذلك`);
      if (total && parsed.episode > total) item.reasons.push(`الأنمي المختار فيه ${total} حلقة فقط (ترقيم مطلق؟)`);
      return item;
    });
    const usable = items.filter(item => item.status === 'ready');
    const series = new Set(usable.map(item => item.series).filter(Boolean));
    const perEpisode = new Map();
    for (const item of usable) perEpisode.set(item.episode, (perEpisode.get(item.episode) || 0) + 1);
    for (const item of usable) {
      if (series.size > 1) item.reasons.push('الأرشيف يحتوي أكثر من اسم عمل');
      if (item.episode !== null && perEpisode.get(item.episode) > 1) item.reasons.push('أكثر من ملف لنفس رقم الحلقة: اختر واحداً');
      if (item.episode !== null) {
        const old = store.getTranslation(jobKey(anilistId, item.episode));
        if (old && contentHash(old.content) === item.sha256) { item.status = 'duplicate'; item.reasons.push('محفوظة مسبقاً'); continue; }
        if (old?.origin === 'archive') item.exists = true;
      }
      const twin = sameContent(item.sha256)[0];
      if (twin) item.reasons.push('المحتوى نفسه مربوط بـ ' + twin);
      if (item.reasons.length) item.status = 'review';
    }
    if (batches.size >= 3) batches.delete(batches.keys().next().value);
    const token = randomUUID();
    batches.set(token, { at: Date.now(), anilistId, files: found.files, items, title: info?.title || '' });
    return { token, anilistId, title: info?.title || '', verified: Boolean(info), items: items.map(({ series: _, sha256, ...item }) => item), ignored: found.ignored, rejectedEntries: found.rejected };
  }

  /** يستورد فقط ما أرسله المدير. العناصر المشكوك فيها تتطلب confirmed. */
  function commit({ token, items, replace = false, provider, release, translator, title }) {
    expire();
    const batch = batches.get(token);
    if (!batch) throw fail(410, 'انتهت المعاينة، أعد رفع الملف');
    if (!Array.isArray(items) || !items.length) throw fail(400, 'لم تحدد أي ملف');
    const chosen = items.map(wanted => {
      const item = batch.items[wanted.id];
      const episode = Number(wanted.episode);
      if (!item) throw fail(400, 'عنصر غير معروف');
      if (wanted.episode === null || wanted.episode === '' || !Number.isFinite(episode) || episode < 0 || episode > 5000) throw fail(400, 'رقم حلقة غير صالح: ' + item.name);
      if (item.status !== 'ready' && item.status !== 'rejected' && wanted.confirmed !== true) throw fail(400, 'يلزم تأكيد المراجعة: ' + item.name);
      if (item.status === 'ready' && episode !== item.episode && wanted.confirmed !== true) throw fail(400, 'يلزم تأكيد تعديل الرقم: ' + item.name);
      return { item, episode };
    });
    const episodes = chosen.map(x => x.episode);
    if (new Set(episodes).size !== episodes.length) throw fail(400, 'اخترت ملفين لنفس الحلقة');
    const results = chosen.map(({ item, episode }) => {
      try {
        if (item.status === 'rejected') throw new Error(item.reasons[0]);
        return { name: item.name, ...importOne({ anilistId: batch.anilistId, episode, bytes: batch.files[item.id].read(), replace, provider, release, translator: translator || item.translator, title: title || batch.title, sourceFile: item.name }) };
      } catch (error) { return { name: item.name, episode, added: false, reason: error.message }; }
    });
    batches.delete(token);
    const added = results.filter(r => r.added).length;
    const duplicates = results.filter(r => r.duplicate).length;
    return { added, duplicates, rejected: results.length - added - duplicates, results };
  }

  function overview() {
    const groups = new Map();
    const hashes = new Map();
    const all = store.listTranslations();
    for (const item of all) {
      const group = groups.get(item.anilistId) || { anilistId: item.anilistId, title: '', episodes: [] };
      group.title ||= item.title || store.getAnime(item.anilistId)?.anime?.title || data.requests[item.key]?.title || data.jobs[item.key]?.title || '';
      group.episodes.push(item.episode);
      groups.set(item.anilistId, group);
      hashes.set(item.sha256, [...(hashes.get(item.sha256) || []), item.key]);
    }
    // "بلا ترجمة" = أنميات يعرفها الخادم (السجل أو الطلبات أو القائمة) ولا ملف لها.
    const known = new Map();
    for (const record of store.listAnime()) known.set(record.anilistId, record.anime?.title || '');
    for (const row of [...Object.values(data.requests), ...Object.values(data.jobs)]) if (!known.get(row.anilistId)) known.set(row.anilistId, row.title || '');
    const anime = [...groups.values()].map(g => ({ ...g, count: g.episodes.length, episodes: g.episodes.sort((a, b) => a - b) }));
    const missing = [...known].filter(([id]) => !groups.has(id)).map(([anilistId, title]) => ({ anilistId, title }));
    const duplicates = [...hashes.values()].filter(keys => keys.length > 1);
    const byOrigin = all.reduce((sum, item) => ({ ...sum, [item.origin]: (sum[item.origin] || 0) + 1 }), {});
    return { stats: { anime: anime.length, translations: all.length, missing: missing.length, duplicates: duplicates.length, byOrigin }, anime, missing, duplicates };
  }

  function remove(anilistId, episode) {
    const key = jobKey(anilistId, episode);
    if (!store.hasTranslation(key)) throw fail(404, 'لا توجد ترجمة');
    store.deleteTranslation(key);
    delete data.jobs[key];
    if (data.requests[key]) data.requests[key].status = 'pending';
    store.save();
    return { ok: true };
  }

  function move(from, to, replace = false) {
    const source = store.getTranslation(jobKey(from.anilistId, from.episode));
    if (!source) throw fail(404, 'لا توجد ترجمة');
    const target = jobKey(to.anilistId, to.episode);
    if (target === jobKey(from.anilistId, from.episode)) throw fail(400, 'الحلقة نفسها');
    if (store.hasTranslation(target) && !replace) throw fail(409, 'الحلقة الهدف فيها ترجمة، فعّل الاستبدال');
    store.putTranslation(target, { ...source, title: from.anilistId === to.anilistId ? source.title : '' }, { force: true }); // نقل صريح من المدير
    remove(from.anilistId, from.episode);
    if (data.jobs[target]) Object.assign(data.jobs[target], { status: 'completed', progress: 100, error: '' });
    store.save();
    return { ok: true };
  }

  return { importOne, stage, commit, overview, remove, move };
}
