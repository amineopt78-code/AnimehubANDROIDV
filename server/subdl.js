// البحث عن ترجمة عربية جاهزة في SubDL. لا نختار عنواناً أو حلقة بتطابق تقريبي.
const API = 'https://api.subdl.com';
const DOWNLOAD = 'https://dl.subdl.com';

const normalizeTitle = value => String(value || '')
  .normalize('NFKC')
  .replace(/\p{M}/gu, '')
  .toLocaleLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, '');

const isArabic = value => /^(?:ar|ara)(?:[-_]|$)/i.test(String(value || '').trim())
  || /arabic|العربية|عربي/i.test(String(value || ''));

function fileUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value, DOWNLOAD);
    return url.protocol === 'https:' && url.hostname === 'dl.subdl.com'
      && /^\/subtitle\/[\w-]+\/[\w-]+$/.test(url.pathname) ? url.href : '';
  } catch { return ''; }
}

async function apiJson(path, apiKey, signal) {
  const timeout = AbortSignal.timeout(15000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(API + path, {
    headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
    signal: requestSignal
  });
  if (!response.ok) throw new Error('SubDL HTTP ' + response.status);
  const data = await response.json();
  if (data?.status === false) throw new Error(String(data.error || 'SubDL search failed'));
  return data;
}

/**
 * Resolve one exact TV title, then fetch only Arabic files whose episode number
 * exactly matches the requested episode. Ambiguous titles and unnumbered files
 * are deliberately ignored instead of risking a wrong subtitle.
 */
export async function discoverSubDLTrack(title, episode, { apiKey, signal } = {}) {
  if (!apiKey || !String(title || '').trim() || !Number.isInteger(Number(episode))) return null;

  const query = new URLSearchParams({ q: String(title).trim().slice(0, 160), type: 'tv', limit: '10' });
  const matches = await apiJson('/api/v2/movies/search?' + query, apiKey, signal);
  const wanted = normalizeTitle(title);
  const exact = (Array.isArray(matches.results) ? matches.results : [])
    .filter(item => item?.type === 'tv'
      && [item.name, item.original_name].some(name => normalizeTitle(name) === wanted)
      && item.sd_id != null);
  const ids = [...new Set(exact.map(item => String(item.sd_id)))];
  if (ids.length !== 1) return null;

  const params = new URLSearchParams({
    sd_id: ids[0], type: 'tv', languages: 'ar',
    episode: String(Number(episode)), unpack: '1'
  });
  const found = await apiJson('/api/v2/subtitles/search?' + params, apiKey, signal);
  const subtitles = Array.isArray(found.subtitles) ? found.subtitles : [];
  const candidates = [];

  for (const subtitle of subtitles) {
    const files = Array.isArray(subtitle?.unpack_files) ? subtitle.unpack_files : [];
    for (const file of files) {
      if (Number(file?.episode) !== Number(episode)) continue;
      const language = file.language || file.lang || subtitle.language || subtitle.lang || '';
      if (!isArabic(language)) continue;
      const url = fileUrl(file.url);
      if (!url) continue;
      const name = String(file.name || file.release_name || subtitle.name || '');
      const format = String(file.format || name.split('.').pop() || '').toLowerCase();
      if (!['ass', 'ssa', 'srt', 'vtt'].includes(format)) continue;
      candidates.push({
        url,
        label: 'Arabic',
        language: 'ar',
        format: format === 'ssa' ? 'ass' : format,
        provider: 'SubDL'
      });
    }
  }

  return candidates[0] || null;
}
