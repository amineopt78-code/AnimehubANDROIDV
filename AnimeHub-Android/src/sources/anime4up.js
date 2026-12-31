// sources/anime4up.js — independent Anime4up episode and stream resolver.
// Reimplemented from the public re-3arabi Anime4up provider; CloudflareSolver and all
// challenge-bypass behavior are intentionally excluded.
import { createHttp, requireHost, SourceError } from './http.js';
import { classifyUrl } from '../playback.js';

const BASE = 'https://w1.anime4up.rest';
const UA = 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const decode = s => String(s || '').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
const text = s => decode(String(s || '').replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const norm = s => text(s).normalize('NFKC').toLocaleLowerCase().replace(/[\u064B-\u065F\u0670]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function attrs(s) {
  const out = {};
  for (const m of String(s || '').matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}
function anchors(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const a = attrs(m[1]);
    if (a.href) out.push({ href: a.href, title: text(m[2]) || a.title || a.alt || '', className: a.class || '' });
  }
  return out;
}
function episodeNumber(value) {
  const s = text(value);
  const named = s.match(/(?:الحلقة|episode|ep)\s*#?\s*(\d{1,4})/i);
  if (named) return Number(named[1]);
  try {
    const pathParts = new URL(s).pathname.split('/').filter(Boolean);
    const last = pathParts[pathParts.length - 1];
    if (/^\d{1,4}$/.test(last || '')) return Number(last);
  } catch {}
  const numbers = s.match(/\d{1,4}/g);
  return numbers?.length ? Number(numbers[numbers.length - 1]) : null;
}
function mediaKind(url) {
  const kind = classifyUrl(url);
  return kind === 'embed' ? 'embed' : kind;
}
function safeUrl(value, base, allowedHosts) {
  try {
    const u = new URL(decode(value).replace(/\\\//g, '/'), base);
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (allowedHosts && !allowedHosts.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) return '';
    return u.href;
  } catch { return ''; }
}

export function createAnime4up({ request, baseUrl = BASE }) {
  const http = createHttp(request, { userAgent: UA });
  const base = new URL(baseUrl).origin;
  const baseHost = 'anime4up.rest';
  const docHeaders = referer => ({ Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Upgrade-Insecure-Requests': '1', ...(referer ? { Referer: referer } : {}) });
  const cache = new Map();

  async function searchAnime(titles) {
    for (const title of titles) {
      const url = new URL('/', base);
      url.searchParams.set('s', title);
      const res = http.requireOk(await http.get(url.href, { headers: docHeaders(base + '/') }), 'بحث Anime4up');
      const wanted = norm(title);
      const candidates = anchors(res.data).map(a => {
        const href = safeUrl(a.href, res.url || url.href, [baseHost]);
        if (!href) return null;
        const path = new URL(href).pathname.toLowerCase();
        if (/\/(?:episode|watch)\//.test(path) || path === '/' || /\.(?:jpg|jpeg|png|webp|svg)$/i.test(path)) return null;
        const candidate = norm(a.title);
        if (!candidate || candidate.length < 3) return null;
        const exact = candidate === wanted;
        const includes = candidate.includes(wanted) || wanted.includes(candidate);
        const wantedTokens = wanted.split(' ').filter(token => token.length > 2);
        const candidateTokens = new Set(candidate.split(' '));
        const overlap = wantedTokens.length ? wantedTokens.filter(token => candidateTokens.has(token)).length / wantedTokens.length : 0;
        const cardBoost = /anime-card-title/i.test(a.className) ? 1 : 0;
        const score = exact ? 5 + cardBoost : includes ? 4 + cardBoost : overlap >= 0.7 ? 2 + cardBoost : 0;
        return score ? { href, score } : null;
      }).filter(Boolean).sort((a, b) => b.score - a.score);
      if (candidates.length) return candidates[0].href;
    }
    return '';
  }

  async function findEpisodeUrl(titles, episode) {
    const names = [...new Set((Array.isArray(titles) ? titles : [titles]).map(x => String(x || '').trim()).filter(Boolean))].slice(0, 6);
    const ep = Number(episode);
    if (!names.length || !Number.isInteger(ep) || ep < 1) return '';
    const key = names.map(norm).join('|') + ':' + ep;
    if (cache.has(key)) return cache.get(key);
    const animeUrl = await searchAnime(names);
    if (!animeUrl) { cache.set(key, ''); return ''; }
    const anime = http.requireOk(await http.get(animeUrl, { headers: docHeaders(base + '/') }), 'صفحة الأنمي');
    let episodeLinks = anchors(anime.data).filter(a => /\/episode\//i.test(a.href));
    const first = anime.data.match(/class=["'][^"']*anime-first-ep[^"']*["'][^>]*href=["']([^"']+)["']/i)?.[1]
      || anime.data.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*anime-first-ep/i)?.[1]
      || anime.data.match(/id=["']episodesList["'][\s\S]{0,5000}?<a\b[^>]*href=["']([^"']+)["']/i)?.[1];
    const pickEpisode = list => list.map(a => ({
      ...a, url: safeUrl(a.href, animeUrl, [baseHost]), number: episodeNumber(a.title + ' ' + a.href)
    })).find(a => a.url && a.number === ep);
    let match = pickEpisode(episodeLinks);
    // Anime4up stores the complete episode sidebar on the first episode page.
    // Use it when the anime detail page only exposes a first/featured episode link.
    if (!match && first) {
      const epPage = safeUrl(first, animeUrl, [baseHost]);
      if (epPage) {
        const page = http.requireOk(await http.get(epPage, { headers: docHeaders(animeUrl) }), 'قائمة الحلقات');
        const sidebar = page.data.match(/<ul\b[^>]*class=["'][^"']*all-episodes-list[^"']*["'][^>]*>([\s\S]*?)<\/ul>/i)?.[1];
        const listed = anchors(sidebar || page.data).filter(a => /\/episode\//i.test(a.href));
        match = pickEpisode(listed);
      }
    }
    const result = match?.url || '';
    cache.set(key, result);
    return result;
  }

  async function links(episodeUrl) {
    const start = requireHost(episodeUrl, baseHost);
    const page = http.requireOk(await http.get(start, { headers: docHeaders(base + '/') }), 'صفحة حلقة Anime4up');
    const finalUrl = page.url || start;
    const origin = new URL(finalUrl).origin;
    const episodeId = page.data.match(/id=["']ep-comments["'][^>]*data-ep=["'](\d+)["']/i)?.[1]
      || page.data.match(/data-ep=["'](\d+)["'][^>]*id=["']ep-comments["']/i)?.[1]
      || page.data.match(/\bepisodeId\s*=\s*["']?(\d+)/i)?.[1];
    if (!episodeId) throw new SourceError('لم أجد رقم الحلقة في صفحة Anime4up.');
    const serverItems = [...String(page.data).matchAll(/<li\b([^>]*\bdata-watch[^>]*)>([\s\S]*?)<\/li>/gi)];
    if (!serverItems.length) return { links: [], notes: ['لم تظهر قائمة سيرفرات المشاهدة في صفحة الحلقة.'] };
    const endpoint = finalUrl.split('?')[0] + (finalUrl.includes('?') ? '?a4sl_media=1' : '/?a4sl_media=1');
    const links = [], notes = [], seen = new Set();
    for (const match of serverItems.slice(0, 12)) {
      const a = attrs(match[1]);
      const raw = a['data-watch'] || '';
      const label = text(match[2].match(/class=["'][^"']*watch-server-name[^"']*["'][^>]*>([\s\S]*?)<\//i)?.[1]) || 'Anime4up';
      if (!raw) continue;
      let target = safeUrl(raw, finalUrl);
      if (!/^https?:\/\//i.test(raw)) {
        const body = new URLSearchParams({ ep: episodeId, kind: 'watch', id: raw }).toString();
        const response = await http.post(endpoint, {
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Origin: origin, Referer: finalUrl },
          body
        });
        if (response.status === 429) { notes.push('Anime4up يحدّ الطلبات حاليًا (HTTP 429).'); break; }
        if (response.status < 200 || response.status > 299) { notes.push(label + ': تعذر حل السيرفر (HTTP ' + response.status + ').'); continue; }
        try { target = safeUrl(JSON.parse(response.data)?.play, finalUrl); } catch {}
      }
      if (!target || seen.has(target)) continue;
      seen.add(target);
      const host = new URL(target).hostname.toLowerCase();
      if (/mega\.(nz|co\.nz)$/.test(host)) {
        links.push({ label, url: target, kind: 'embed', quality: null, headers: { Referer: finalUrl }, serverCode: 'MEGA' });
        continue;
      }
      const path = new URL(target).pathname.toLowerCase();
      if (/\.(m3u8|mp4|webm|m4v)(?:$|\/)/.test(path)) {
        links.push({ label, url: target, kind: mediaKind(target), quality: null, headers: { Referer: finalUrl }, serverCode: 'ANIME4UP' });
        continue;
      }
      // The source's VnxPlayer variant exposes its actual HLS URL in the page script.
      try {
        const embed = http.requireOk(await http.get(target, { headers: docHeaders(finalUrl) }), 'صفحة مشغّل ' + label);
        const stream = String(embed.data).match(/\blet\s+streamUrl\s*=\s*["']([^"']+)["']/i)?.[1]
          || String(embed.data).match(/["'](?:file|src)["']\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i)?.[1];
        const resolved = stream ? safeUrl(stream, target) : '';
        if (resolved && /\.(m3u8|mp4|webm)(?:$|[?#])/i.test(resolved)) {
          const playerOrigin = new URL(target).origin;
          links.push({ label, url: resolved, kind: mediaKind(resolved), quality: null, headers: { Referer: playerOrigin + '/', Origin: playerOrigin, 'User-Agent': UA }, serverCode: 'ANIME4UP' });
        } else notes.push(label + ': رابط مشغّل خارجي يحتاج مستخرجًا غير متوفر بعد.');
      } catch (error) { notes.push(label + ': ' + (error.message || 'تعذر استخراج رابط التشغيل.')); }
    }
    return { links, notes };
  }

  return { id: 'anime4up', findEpisodeUrl, links };
}
