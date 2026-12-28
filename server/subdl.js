// البحث عن ترجمة عربية جاهزة في SubDL (API v2). لا نختار عنواناً أو حلقة بتطابق تقريبي.
import { parseCues } from '../AnimeHub-Android/src/translate.js';
import { decodeSubtitle } from '../AnimeHub-Android/src/subtitle-format.js';

const API = 'https://api.subdl.com';
const DOWNLOAD = 'https://dl.subdl.com';
const MAX_BYTES = 5 * 1024 * 1024;
const FORMATS = ['ass', 'ssa', 'srt', 'vtt'];

const normalizeTitle = value => String(value || '')
  .normalize('NFKD')
  .replace(/\p{M}/gu, '')
  .toLocaleLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, '');

const isArabic = value => /^(?:ar|ara)(?:[-_]|$)/i.test(String(value || '').trim())
  || /arabic|العربية|عربي/i.test(String(value || ''));

const failure = (status, message) => Object.assign(new Error(message), { status });

function fileUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value, DOWNLOAD);
    return url.protocol === 'https:' && url.hostname === 'dl.subdl.com'
      && url.pathname.startsWith('/subtitle/') && !/\.zip$/i.test(url.pathname) ? url.href : '';
  } catch { return ''; }
}

/** يفصل "Season 2" أو "2nd Season" من العنوان لأن SubDL يسجل المواسم تحت عنوان واحد. */
export function splitSeason(title) {
  const match = String(title).match(/^(.*?)[\s:-]+(?:season\s*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+season)\s*$/i);
  return match ? { name: match[1].trim(), season: Number(match[2] || match[3]) } : { name: String(title).trim(), season: 0 };
}

/** رقم الحلقة من اسم الملف، بأنماط صريحة فقط (لا نقرأ 1080p أو السنة كرقم حلقة). */
export function episodeFromName(name) {
  const base = String(name || '').replace(/\.[a-z0-9]{2,4}$/i, '');
  const match = base.match(/(?:^|[^a-z0-9])(?:S\d{1,2}[ ._-]?)?(?:E|EP|Episode)[ ._-]?(\d{1,4})(?!\d)/i)
    || base.match(/الحلقة[ ._-]*(\d{1,4})/)
    || base.match(/ - (\d{1,4})(?:v\d)?(?=$| ?[[(])/)
    || base.match(/\[(\d{2,3})(?:v\d)?\]/);
  return match ? Number(match[1]) : null;
}

async function apiJson(path, apiKey, signal) {
  const timeout = AbortSignal.timeout(15000);
  let response;
  try {
    response = await fetch(API + path, {
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
  } catch (error) {
    throw failure(502, error.name === 'TimeoutError' ? 'انتهت مهلة SubDL' : 'تعذر الاتصال بـ SubDL');
  }
  if (response.status === 401 || response.status === 403) throw failure(502, `SubDL رفض المفتاح (HTTP ${response.status})`);
  if (response.status === 429) throw failure(429, 'تجاوزت حد طلبات SubDL (HTTP 429)، حاول لاحقاً');
  if (!response.ok) throw failure(502, 'SubDL HTTP ' + response.status);
  let data;
  try { data = await response.json(); } catch { throw failure(502, 'رد SubDL ليس JSON صالحاً'); }
  if (!data || typeof data !== 'object' || data.status === false || data.error) {
    const message = data?.error?.message || data?.error?.code || data?.error || 'فشل البحث';
    throw failure(502, 'SubDL: ' + String(message).slice(0, 200));
  }
  return data;
}

async function findTitle(names, year, apiKey, signal) {
  for (const name of names) {
    const query = new URLSearchParams({ q: name, type: 'tv', limit: '10' });
    const data = await apiJson('/api/v2/movies/search?' + query, apiKey, signal);
    if (!Array.isArray(data.results)) throw failure(502, 'رد SubDL لا يحتوي قائمة نتائج');
    const wanted = normalizeTitle(name);
    let exact = data.results.filter(item => item?.type === 'tv' && item.sd_id != null
      && [item.name, item.original_name].some(value => normalizeTitle(value) === wanted));
    if (new Set(exact.map(item => String(item.sd_id))).size > 1 && year) {
      exact = exact.filter(item => Number(item.year) === year);
    }
    const ids = [...new Set(exact.map(item => String(item.sd_id)))];
    if (ids.length === 1) return { id: ids[0] };
    if (ids.length > 1) return { reason: `أكثر من عمل في SubDL باسم «${name}»` };
  }
  return { reason: `لم يجد SubDL عملاً باسم «${names.join('» أو «')}»` };
}

function collect(subtitles, episode, season, apiKey) {
  const candidates = [];
  const rightSeason = value => {
    const found = Number(value) || 0;
    if (!found) return true;
    // دون موسم في العنوان: حلقة صغيرة من موسم لاحق رقمها نسبي وليست المطلوبة.
    return season ? found === season : found === 1 || episode >= 100;
  };
  for (const subtitle of subtitles) {
    const language = subtitle?.language || subtitle?.lang || '';
    const files = Array.isArray(subtitle?.unpack_files) ? subtitle.unpack_files : [];
    for (const file of files) {
      const name = String(file?.name || file?.release_name || '');
      const number = Number(file?.episode) || episodeFromName(name);
      if (number !== episode || !rightSeason(file.season ?? subtitle.season)) continue;
      if (!isArabic(file.language || file.lang || language)) continue;
      const url = fileUrl(file.url);
      const format = String(file.format || name.split('.').pop() || '').toLowerCase();
      if (!url || !FORMATS.includes(format)) continue;
      candidates.push({ url, format: format === 'ssa' ? 'ass' : format });
    }
    // بعض النتائج ملف حلقة واحدة دون قائمة ملفات: ننزل أول ملف من الأرشيف.
    if (!files.length && subtitle?.n_id && Number(subtitle.episode) === episode && !subtitle.full_season
      && isArabic(language) && rightSeason(subtitle.season)) {
      candidates.push({
        url: `${API}/api/v2/subtitles/${encodeURIComponent(subtitle.n_id)}/download?format=file`,
        format: 'auto', headers: { Authorization: 'Bearer ' + apiKey }
      });
    }
  }
  return candidates.map(c => ({ ...c, label: 'Arabic', language: 'ar', provider: 'SubDL' }));
}

/** يعيد الملفات المرشحة للحلقة، أو سبب عدم وجودها. */
export async function findSubDL(title, episode, { apiKey, signal, titles = [], year = 0 } = {}) {
  const number = Number(episode);
  if (!apiKey) return { candidates: [], reason: 'مفتاح SubDL غير مضبوط' };
  const parsed = [title, ...titles].map(v => splitSeason(String(v || '').trim().slice(0, 160)));
  // SubDL يُبحث فيه بالأسماء اللاتينية أو اليابانية؛ الأسماء العربية لا تطابق.
  const usable = parsed.filter(x => x.name.length >= 2 && !/\p{Script=Arabic}/u.test(x.name));
  const names = [...new Map(usable.map(x => [normalizeTitle(x.name), x.name])).values()].slice(0, 3);
  if (!names.length || !Number.isInteger(number)) return { candidates: [], reason: 'اسم الأنمي أو رقم الحلقة غير صالح للبحث' };
  const season = parsed.find(x => x.season)?.season || 0;

  const match = await findTitle(names, Number(year) || 0, apiKey, signal);
  if (!match.id) return { candidates: [], reason: match.reason };

  // المحاولة الثانية تشمل حزم المواسم الكاملة.
  for (const extra of [{}, { full_season: '1' }]) {
    const params = new URLSearchParams({
      sd_id: match.id, type: 'tv', languages: 'ar', unpack: '1',
      ...(season ? { season: String(season) } : {}),
      ...(extra.full_season ? extra : { episode: String(number) })
    });
    const found = await apiJson('/api/v2/subtitles/search?' + params, apiKey, signal);
    if (!Array.isArray(found.subtitles)) throw failure(502, 'رد SubDL لا يحتوي قائمة ترجمات');
    const candidates = collect(found.subtitles, number, season, apiKey);
    if (candidates.length) return { candidates };
  }
  return { candidates: [], reason: `لا يوجد في SubDL ملف عربي للحلقة ${number}` };
}

export async function discoverSubDLTrack(title, episode, options = {}) {
  return (await findSubDL(title, episode, options)).candidates[0] || null;
}

/** يتحقق أن البايتات ملف ترجمة عربي فعلاً وليست صفحة HTML أو JSON خطأ أو أرشيفاً. */
export function readSubtitleBytes(bytes) {
  if (!bytes.length) throw new Error('ملف فارغ');
  if (bytes.length > MAX_BYTES) throw new Error('الملف أكبر من 5MB');
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error('وصل أرشيف ZIP بدل ملف ترجمة');
  const content = decodeSubtitle(bytes);
  if (/^\uFEFF?\s*(<|\{)/.test(content)) throw new Error('وصلت صفحة أو رسالة خطأ بدل ملف ترجمة');
  const { format, cues } = parseCues(content);
  if (!cues.length) throw new Error('الملف لا يحتوي أي سطر ترجمة');
  if (!cues.some(cue => /\p{Script=Arabic}/u.test(cue.text))) throw new Error('الملف لا يحتوي نصاً عربياً');
  return { content, format };
}

/** يبحث وينزّل، ويجرب حتى ثلاثة ملفات. يرمي خطأ برسالة تشرح السبب. */
export async function fetchSubDLSubtitle(title, episode, options) {
  const { candidates, reason } = await findSubDL(title, episode, options);
  if (!candidates.length) throw failure(404, reason);
  const errors = [];
  for (const track of candidates.slice(0, 3)) {
    try {
      const timeout = AbortSignal.timeout(15000);
      const response = await fetch(track.url, {
        headers: track.headers || {},
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return readSubtitleBytes(new Uint8Array(await response.arrayBuffer()));
    } catch (error) {
      errors.push(error.name === 'TimeoutError' ? 'انتهت المهلة' : error.message);
    }
  }
  throw failure(502, 'تعذر تنزيل ملف صالح من SubDL: ' + errors.join(' | '));
}
