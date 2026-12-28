// sources/witanime.js — Witanime link resolver. Independent of the other sources.
//
// Flow re-implemented from the Witanime provider in Abodabodd/re-3arabi (used and adapted with
// attribution; no code copied; its CloudflareSolver is NOT used):
//   watch page (CSRF) -> POST .../sources -> per-server token -> stream-source -> gate redirect -> embed URL
// The site rate-limits the gate endpoints. This resolver stops at the first HTTP 429 and reports it.
// Hosts that end in an embed page stay kind "embed": they are not media files and are never passed
// to the player as if they were.
// NOTE: Witanime rotates domains; pass `baseUrl` when it moves.
import { createHttp, requireHost, SourceError, SourceRateLimitedError } from './http.js';
import { classifyUrl } from '../playback.js';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_SERVERS = 8;
const CSRF = [/name=['"]csrf-token['"]\s+content=['"]([^'"]+)['"]/, /data-csrf=['"]([^'"]+)['"]/];

export function createWitanime({ request, baseUrl = 'https://witanime.site', sleep = ms => new Promise(r => setTimeout(r, ms)), gateDelayMs = 2000 }) {
  const http = createHttp(request, { userAgent: USER_AGENT });
  const host = new URL(baseUrl).hostname;
  const abs = path => new URL(String(path).trim(), baseUrl).href;
  const documentHeaders = referer => ({
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': referer ? 'same-origin' : 'none', ...(referer ? { Referer: referer } : {})
  });
  const ajaxHeaders = (csrf, referer) => ({
    Accept: 'application/json', 'X-CSRF-TOKEN': csrf, Origin: baseUrl, Referer: referer,
    'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty'
  });

  function parseServers(root) {
    const out = [];
    const group = (obj, isStream) => {
      for (const [quality, list] of Object.entries(obj || {})) {
        for (const item of Array.isArray(list) ? list : []) {
          if (item?.token) out.push({ quality, label: item.label || item.name || (isStream ? 'Server' : 'Download'), token: String(item.token), isStream });
        }
      }
    };
    group(root.players, true); group(root.downloads, false);
    for (const version of Object.values(root.versions || {})) { group(version?.players, true); group(version?.downloads, false); }
    return out;
  }

  async function unlock(server, csrf, watchUrl) {
    const token = encodeURIComponent(server.token);
    const kind = server.isStream ? 'stream' : 'download';
    const source = await http.post(`${baseUrl}/watch/${kind}-source/${token}`, { headers: ajaxHeaders(csrf, watchUrl) });
    if (source.status === 429) return { rateLimited: true };
    if (source.status < 200 || source.status > 299) return { failed: `HTTP ${source.status} من ${kind}-source` };

    let gatePath = `/watch/${kind}-gate/${token}`, policy = 'no-referrer';
    try { const json = JSON.parse(source.data); if (json.gateUrl) gatePath = json.gateUrl; if (json.referrerPolicy) policy = json.referrerPolicy; } catch { /* default gate */ }
    const headers = { ...documentHeaders(server.isStream ? null : watchUrl), ...(server.isStream ? { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'iframe' } : {}) };
    if (server.isStream && /^origin$/i.test(policy)) headers.Referer = baseUrl + '/';
    const gate = await http.get(requireHost(abs(gatePath), host), { headers, followRedirects: false });
    if (gate.status === 429) return { rateLimited: true };
    let target = gate.headers.location;
    if (!target && server.isStream) {
      const body = String(gate.data);
      target = body.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1] || body.match(/url=['"]([^'"]+)['"]/)?.[1] || body.match(/href=["'](https?:\/\/[^"']+)["']/)?.[1];
    }
    if (!target) return { failed: 'لم يعطِ الموقع رابطًا' };
    const resolved = abs(target);
    if (!resolved.startsWith('https://')) return { failed: 'الرابط غير مشفّر (HTTPS فقط)' };
    return { url: resolved };
  }

  return {
    id: 'witanime',
    async links(watchUrl) {
      const start = requireHost(String(watchUrl).split('?')[0].replace(/\/+$/, ''), host);
      const page = http.requireOk(await http.get(start, { headers: documentHeaders(baseUrl + '/') }), 'صفحة الحلقة');
      const body = String(page.data);
      const csrf = CSRF.map(re => body.match(re)?.[1]).find(Boolean);
      if (!csrf) throw new SourceError('لم أجد رمز CSRF في صفحة الحلقة؛ غالبًا تغيّر تصميم الموقع.');
      const sourcesPath = body.match(/sourcesUrl\s*:\s*['"]([^'"]+)['"]/)?.[1]?.replace(/\\\//g, '/') || `${page.url.split('?')[0].replace(/\/+$/, '')}/sources`;

      await sleep(300);
      const list = await http.post(requireHost(abs(sourcesPath), host), { headers: ajaxHeaders(csrf, page.url) });
      if (list.status === 429) return { links: [], notes: ['Witanime يحدّ الطلبات حاليًا (HTTP 429). أعد المحاولة بعد دقيقة.'] };
      http.requireOk(list, 'قائمة السيرفرات');
      let servers;
      try { servers = parseServers(JSON.parse(list.data)); } catch { throw new SourceError('قائمة سيرفرات Witanime بصيغة غير متوقعة.'); }
      if (!servers.length) return { links: [], notes: ['لا توجد سيرفرات لهذه الحلقة.'] };

      const ordered = servers.sort((a, b) => Number(b.isStream) - Number(a.isStream)).slice(0, MAX_SERVERS);
      const links = [], notes = [];
      for (const [index, server] of ordered.entries()) {
        let result;
        try { result = await unlock(server, csrf, page.url); } catch (error) {
          if (error instanceof SourceRateLimitedError) result = { rateLimited: true }; else throw error;
        }
        if (result.rateLimited) {
          notes.push(`توقّف الجلب عند السيرفر ${server.label} لأن Witanime أعاد HTTP 429. تم عرض ما نجح قبله فقط؛ أعد المحاولة لاحقًا.`);
          break;
        }
        if (result.failed) notes.push(`السيرفر ${server.label}: ${result.failed}`);
        else links.push({
          label: (server.isStream ? '' : 'تحميل · ') + `${server.label} ${server.quality}`.trim(), url: result.url, kind: classifyUrl(result.url),
          quality: Number(server.quality.replace(/\D/g, '')) || null, headers: { Referer: baseUrl + '/' }, serverCode: 'WITANIME'
        });
        if (index < ordered.length - 1) await sleep(gateDelayMs);
      }
      const seen = new Set();
      return { links: links.filter(l => !seen.has(l.url) && seen.add(l.url)), notes };
    }
  };
}
