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

export function createWitanime({ request, baseUrl = 'https://witanime.site', sleep = ms => new Promise(r => setTimeout(r, ms)), gateDelayMs = 2000, webViewSources = null, webViewResolve = null }) {
  const http = createHttp(request, { userAgent: USER_AGENT });
  const host = new URL(baseUrl).hostname;
  const abs = path => new URL(String(path).trim(), baseUrl).href;
  const documentHeaders = referer => ({
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': referer ? 'same-origin' : 'none', ...(referer ? { Referer: referer } : {})
  });
  const ajaxHeaders = (csrf, referer) => ({
    Accept: 'application/json', 'X-CSRF-TOKEN': csrf, Origin: new URL(referer).origin, Referer: referer,
    'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty'
  });

  // Some mirrors redirect the AJAX route to its canonical trailing-slash URL.
  // Do not let a 301/302 silently turn this POST into a GET.
  async function postAjax(url, options) {
    let response = await http.post(url, { ...options, followRedirects: false });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
      const redirected = requireHost(new URL(response.headers.location, url).href, host);
      if (new URL(redirected).origin !== new URL(url).origin) {
        throw new SourceError('رفض تحويل طلب Witanime إلى نطاق آخر.');
      }
      response = await http.post(redirected, { ...options, followRedirects: false });
    }
    return response;
  }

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
    // Witanime binds the source token and gate navigation to the same browser session.
    // Resolve both inside the native WebView, with the gate's required no-referrer policy.
    if (webViewResolve) {
      try {
        const result = await webViewResolve({ watchUrl, kind, token: server.token, csrfToken: csrf });
        const resolved = String(result?.url || '');
        if (!/^https:\/\//i.test(resolved)) return { failed: 'WebView لم يُرجع رابط HTTPS صالحًا' };
        if (isKnownInterstitial(resolved)) return { failed: 'Witanime أعاد نطاق تحويل وسيطًا وليس رابط تشغيل' };
        return { url: resolved };
      } catch (error) {
        return { failed: error?.message || 'تعذر فتح السيرفر داخل WebView' };
      }
    }

    const source = await http.post(`${baseUrl}/watch/${kind}-source/${token}`, { headers: ajaxHeaders(csrf, watchUrl), body: '' });
    if (source.status === 429) return { rateLimited: true };
    if (source.status < 200 || source.status > 299) return { failed: `HTTP ${source.status} من ${kind}-source` };
    const gate = await http.get(`${baseUrl}/watch/${kind}-gate/${token}`, {
      headers: { ...documentHeaders(null), Referer: undefined }, followRedirects: false
    });
    if (gate.status === 429) return { rateLimited: true };
    const target = gate.headers.location;
    if (!target) return { failed: `HTTP ${gate.status} من ${kind}-gate أو لم يُرجع تحويلًا` };
    const resolved = new URL(target, baseUrl).href;
    if (!resolved.startsWith('https://')) return { failed: 'الرابط غير مشفّر (HTTPS فقط)' };
    if (isKnownInterstitial(resolved)) return { failed: 'Witanime أعاد نطاق تحويل وسيطًا وليس رابط تشغيل' };
    return { url: resolved };
  }

  const episodeCache = new Map();

  const decodeHtml = value => String(value || '')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
  const plainText = value => decodeHtml(String(value || '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const normalizeTitle = value => plainText(value).normalize('NFKC').toLocaleLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  function anchors(html) {
    const out = [];
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    for (const match of String(html || '').matchAll(re)) {
      const href = match[1].match(/\bhref\s*=\s*(['"])(.*?)\1/i)?.[2];
      if (!href) continue;
      const title = match[1].match(/\btitle\s*=\s*(['"])(.*?)\1/i)?.[2] || '';
      const alt = match[2].match(/\balt\s*=\s*(['"])(.*?)\1/i)?.[2] || '';
      out.push({ href: decodeHtml(href), text: plainText(match[2]), title: plainText(title), alt: plainText(alt) });
    }
    return out;
  }
  function isKnownInterstitial(value) {
    try {
      const host = new URL(value).hostname.toLowerCase();
      return host === 'displayendpointstarring.com' || host.endsWith('.displayendpointstarring.com');
    } catch { return false; }
  }

  function isMegaUrl(value) {
    try {
      const u = new URL(value);
      return ['mega.nz', 'www.mega.nz', 'mega.co.nz', 'www.mega.co.nz'].includes(u.hostname.toLowerCase())
        && (u.pathname === '/' || /^\/(?:file|embed)\/[A-Za-z0-9_-]+\/?$/.test(u.pathname))
        && Boolean(u.hash);
    } catch { return false; }
  }

  // Map only providers that the app's external-server launcher already supports.
  function serverCodeFor(label, value) {
    const name = String(label || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const aliases = { PIXELDRAIN: 'PD', PIXELDRAIN2: 'PD', MEDIAFIRE: 'MF', MEDIAFIRE2: 'MF2', GOFILE: 'GOFILE', STREAMWISH: 'STREAMWISH', VIDHIDE: 'VIDHIDE', MEGA: 'WITANIME_MEGA', YONAPLAY: 'WITANIME_YONAPLAY', GOOGLE: 'WITANIME_GOOGLE', GOOGLEDRIVE: 'WITANIME_GOOGLE', HGCLOUD: 'WITANIME_HGCLOUD', FOURSHARED: 'WITANIME_4SHARED', '4SHARED': 'WITANIME_4SHARED' };
    if (['PD','MF','MF2','GOFILE','STREAMWISH','VIDHIDE'].includes(name)) return name;
    if (aliases[name]) return aliases[name];
    // Witanime labels sometimes append quality/version text to the provider name.
    // Match only a known provider token, not arbitrary partial substrings.
    // Labels may be prefixed with "تحميل" and suffixed with quality,
    // e.g. تحميلYONAPLAY720P; match the provider token anywhere in the normalized label.
    for (const [alias, code] of Object.entries(aliases).sort((a, b) => b[0].length - a[0].length)) {
      if (name.includes(alias)) return code;
    }
    try {
      const host = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
      if (/(^|\.)pixeldrain\.(com|net|dev)$/.test(host)) return 'PD';
      if (/(^|\.)mediafire\.com$/.test(host)) return 'MF';
      if (/(^|\.)gofile\.io$/.test(host)) return 'GOFILE';
      if (/(^|\.)streamwish\.(to|com|net)$/.test(host)) return 'STREAMWISH';
      if (/(^|\.)vidhide\.(com|to|net)$/.test(host)) return 'VIDHIDE';
      if (/(^|\.)mega\.(nz|co\.nz)$/.test(host)) return 'MEGA';
    } catch { }
    return '';
  }

  async function findEpisodeUrl(titles, episode) {
    const names = [...new Set((Array.isArray(titles) ? titles : [titles])
      .map(value => String(value || '').trim()).filter(Boolean))].slice(0, 5);
    const ep = Number(episode);
    if (!names.length || !Number.isInteger(ep) || ep < 1) return '';
    const cacheKey = names.map(normalizeTitle).join('|') + ':' + ep;
    if (episodeCache.has(cacheKey)) return episodeCache.get(cacheKey);
    for (const query of names) {
      const searchUrl = abs('/search?q=' + encodeURIComponent(query));
      const search = http.requireOk(await http.get(searchUrl, { headers: documentHeaders(baseUrl + '/') }), 'بحث Witanime');
      const wanted = normalizeTitle(query);
      const results = anchors(search.data).map(item => {
        let target;
        try { target = new URL(item.href, baseUrl); } catch { return null; }
        if (target.protocol !== 'https:' || target.hostname !== host || !/^\/(?:anime|movie)\//.test(target.pathname)) return null;
        const title = normalizeTitle([item.text, item.title, item.alt].filter(Boolean).join(' '));
        const score = title === wanted ? 3 : title.includes(wanted) || wanted.includes(title) ? 2 : 0;
        return score ? { url: target.href, score } : null;
      }).filter(Boolean).sort((a, b) => b.score - a.score);
      for (const result of results.slice(0, 3)) {
        const detail = http.requireOk(await http.get(result.url, { headers: documentHeaders(baseUrl + '/') }), 'صفحة الأنمي');
        for (const item of anchors(detail.data)) {
          let target;
          try { target = new URL(item.href, baseUrl); } catch { continue; }
          if (target.protocol !== 'https:' || target.hostname !== host || !/^\/watch\//.test(target.pathname)) continue;
          const pathNumber = Number(target.pathname.match(/\/(\d+)\/?$/)?.[1]);
          const textNumber = Number(item.text.match(/(?:الحلقة|episode)\s*(\d+)/i)?.[1]);
          if (pathNumber === ep || (!pathNumber && textNumber === ep)) {
            episodeCache.set(cacheKey, target.href);
            return target.href;
          }
        }
      }
    }
    episodeCache.set(cacheKey, '');
    return '';
  }

  return {
    id: 'witanime',
    findEpisodeUrl,
    async links(watchUrl, { onlyMega = false } = {}) {
      const start = requireHost(String(watchUrl).split('?')[0].replace(/\/+$/, ''), host);
      let page = null;
      let body = '';
      let csrf = '';
      let watchPageUrl = start;
      let rendered = null;
      let directPageFailure = '';
      // On Android, keep the entire Witanime flow in one WebView session:
      // the page, its AJAX-loaded server tokens, and each source unlock must share cookies.
      // Mixing HTTP page/source requests with a fresh WebView unlock loses that session.
      if (webViewSources) {
        rendered = await webViewSources(start);
        if (!rendered || typeof rendered !== 'object') throw new SourceError('WebView Witanime لم يُرجع بيانات صالحة.');
        const finalRenderedUrl = String(rendered.watchUrl || '');
        if (finalRenderedUrl) watchPageUrl = requireHost(finalRenderedUrl, host);
        csrf = String(rendered.csrfToken || '');
      } else {
        page = http.requireOk(await http.get(start, { headers: documentHeaders(baseUrl + '/') }), 'صفحة الحلقة');
        body = String(page.data);
        csrf = CSRF.map(re => body.match(re)?.[1]).find(Boolean) || '';
        watchPageUrl = page.url || start;
      }
      if (!csrf) throw new SourceError(directPageFailure || 'لم أجد رمز CSRF صالحًا في صفحة الحلقة.');
      if (!page && !rendered) throw new SourceError('تعذر تحميل صفحة الحلقة.');

      // Witanime has used both a JS property and a data attribute for this endpoint.
      // Resolve relative URLs against the final episode page, not a stale mirror base.
      const sourcesMatch = body.match(/(?:["']?sourcesUrl["']?)\s*[:=]\s*(['"\x60])([\s\S]*?)\1/i)
        || body.match(/data-sources-url\s*=\s*(['"])(.*?)\1/i)
        || body.match(/["']sources_url["']\s*:\s*(['"])(.*?)\1/i);
      const rawSourcesUrl = sourcesMatch?.[2]
        ? decodeHtml(sourcesMatch[2]).replace(/\\\//g, '/').trim()
        : '';
      // Reference (re-3arabi): the fallback endpoint is built from the FINAL episode URL (after
      // redirects), without query/hash — never from the URL the request started with. A redirected
      // slug/trailing-slash made `<start>/sources` a route that does not exist (HTTP 404).
      const finalWatchPath = watchPageUrl.split('#')[0].split('?')[0].replace(/\/+$/, '');
      const fallbackSourcesUrl = new URL(finalWatchPath + '/sources').href;
      const sourcesUrl = rawSourcesUrl
        ? new URL(rawSourcesUrl, watchPageUrl).href
        : fallbackSourcesUrl;
      const safeSourcesUrl = requireHost(sourcesUrl, host);
      const safeFallbackSourcesUrl = requireHost(fallbackSourcesUrl, host);

      let servers = rendered ? parseServers(rendered) : [];
      let unlockCsrf = csrf;
      let directFailure = directPageFailure;
      if (!rendered) {
        await sleep(300);
        let list = await postAjax(safeSourcesUrl, { headers: ajaxHeaders(csrf, watchPageUrl), body: '' });
        // A stale advertised route may return 404; retry the canonical /sources URL once.
        let usedSourcesUrl = safeSourcesUrl;
        if (list.status === 404 && safeFallbackSourcesUrl !== safeSourcesUrl) {
          list = await postAjax(safeFallbackSourcesUrl, { headers: ajaxHeaders(csrf, watchPageUrl), body: '' });
          usedSourcesUrl = safeFallbackSourcesUrl;
        }
        if (list.status === 429) return { links: [], notes: ['Witanime يحدّ الطلبات حاليًا (HTTP 429). أعد المحاولة بعد دقيقة.'] };
        if (list.status >= 200 && list.status <= 299) {
          try { servers = parseServers(JSON.parse(list.data)); }
          catch { directFailure = 'استجابة AJAX ليست JSON صالحًا'; }
          if (!servers.length && !directFailure) {
            if (webViewSources) directFailure = 'استجابة AJAX لا تحتوي قائمة سيرفرات';
            else return { links: [], notes: ['لا توجد سيرفرات لهذه الحلقة.'] };
          }
        } else {
          const detail = (typeof list.data === 'string' ? plainText(list.data) : JSON.stringify(list.data ?? '')).slice(0, 120);
          directFailure = 'HTTP ' + list.status + ' عند ' + usedSourcesUrl + (detail ? ' · ' + detail : '');
        }
      }

      // Current Witanime loads its player data through Alpine.js after page load. If the
      // direct AJAX route is missing/changed, read the page's own loaded players in Android WebView.
      // This is a normal page load; challenges and site denials are reported, never bypassed.
      if (directFailure && webViewSources && !rendered) {
        rendered = await webViewSources(watchPageUrl);
        if (!rendered || typeof rendered !== 'object') throw new SourceError('WebView Witanime لم يُرجع بيانات صالحة.');
        const finalRenderedUrl = String(rendered.watchUrl || '');
        if (finalRenderedUrl) watchPageUrl = requireHost(finalRenderedUrl, host);
        unlockCsrf = String(rendered.csrfToken || unlockCsrf);
        servers = parseServers(rendered);
        if (!servers.length) throw new SourceError('WebView فتح صفحة Witanime لكن لم يجد سيرفرات. السبب: ' + directFailure);
      } else if (directFailure && !rendered) {
        throw new SourceError('قائمة السيرفرات: ' + directFailure);
      }
      if (!unlockCsrf) throw new SourceError('لم يعثر Witanime على رمز CSRF صالح.');

      const discovered = servers.map(server => ({ label: String(server.label || (server.isStream ? 'مشاهدة' : 'تحميل')), serverCode: serverCodeFor(server.label, ''), quality: Number(String(server.quality).replace(/\D/g, '')) || null, isStream: Boolean(server.isStream) }));
      const ordered = servers.sort((a, b) => Number(/mega/i.test(b.label)) - Number(/mega/i.test(a.label)) || Number(b.isStream) - Number(a.isStream)).slice(0, MAX_SERVERS);
      const links = [], notes = [];
      // Temporary diagnostics: page-side source of the site's own *-source/*-gate calls (hex tokens redacted).
      if (rendered?.dbg) notes.push('[تشخيص Witanime] ' + String(rendered.dbg).slice(0, 5000));
      for (const [index, server] of ordered.entries()) {
        let result;
        try { result = await unlock(server, unlockCsrf, watchPageUrl); } catch (error) {
          if (error instanceof SourceRateLimitedError) result = { rateLimited: true }; else throw error;
        }
        if (result.rateLimited) {
          notes.push(`توقّف الجلب عند السيرفر ${server.label} لأن Witanime أعاد HTTP 429. تم عرض ما نجح قبله فقط؛ أعد المحاولة لاحقًا.`);
          break;
        }
        if (result.failed) notes.push(`السيرفر ${server.label}: ${result.failed}`);
        else links.push({
          label: (server.isStream ? '' : 'تحميل · ') + `${server.label} ${server.quality}`.trim(), url: result.url, kind: classifyUrl(result.url),
          quality: Number(String(server.quality).replace(/\D/g, '')) || null, headers: { Referer: baseUrl + '/' }, serverCode: serverCodeFor(server.label, result.url)
        });
        if (onlyMega && isMegaUrl(result.url)) break;
        if (index < ordered.length - 1) await sleep(gateDelayMs);
      }
      const seen = new Set();
      return { links: links.filter(l => !seen.has(l.url) && seen.add(l.url)), discovered, notes };
    }
  };
}
