// sources/anime3rb.js — Anime3rb link resolver. Independent of the other sources.
//
// Flow re-implemented from the Anim3rb provider in Abodabodd/re-3arabi (used and adapted with
// attribution to that repository, as its README asks; no code copied, and its CloudflareSolver is
// deliberately NOT used):
//   episode page -> video.vid3rb.com player page -> `var video_sources = [...]` -> media URLs
// Final links must be played with Referer https://video.vid3rb.com/ and the same User-Agent.
// Premium-only qualities are reported in `notes` and never unlocked.
import { createHttp, requireHost, SourceError } from './http.js';
import { classifyUrl } from '../playback.js';

const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const BASE = 'https://anime3rb.com';
const PLAYER_BASE = 'https://video.vid3rb.com/';
const PLAYER_URL = /https:(?:\\\/|\/){2}video\.vid3rb\.com(?:\\\/|\/)player(?:\\\/|\/)[^"'\s<]+/;
const VIDEO_SOURCES = /var\s+video_sources\s*=\s*(\[[\s\S]*?\]);/g;
const unescapeUrl = value => String(value).replace(/\\u0026/g, '&').replace(/\\/g, '').replace(/&amp;/g, '&').trim();

export function createAnime3rb({ request }) {
  const http = createHttp(request, { userAgent: USER_AGENT });
  return {
    id: 'anime3rb',
    async links(episodeUrl) {
      const page = http.requireOk(await http.get(requireHost(episodeUrl, 'anime3rb.com')), 'صفحة الحلقة');
      const found = String(page.data).match(PLAYER_URL);
      if (!found) return { links: [], notes: ['لم أجد مشغّل video.vid3rb.com في صفحة الحلقة (قد تكون الحلقة غير متاحة أو تغيّرت الصفحة).'] };
      const playerUrl = requireHost(unescapeUrl(found[0]), 'vid3rb.com');
      const player = http.requireOk(await http.get(playerUrl, { headers: { Referer: BASE + '/', 'Sec-Fetch-Dest': 'iframe' } }), 'صفحة المشغّل');

      const links = [], notes = [];
      let lists = 0, premium = 0;
      for (const match of String(player.data).matchAll(VIDEO_SOURCES)) {
        lists++;
        let items;
        try { items = JSON.parse(match[1]); } catch { notes.push('تعذّر قراءة قائمة المصادر من المشغّل.'); continue; }
        for (const item of Array.isArray(items) ? items : []) {
          const src = unescapeUrl(item?.src || '');
          if (!src) continue;
          if (item.premium === true || item.premium === 'true') { premium++; continue; }
          const label = String(item.label || 'Unknown');
          const kind = classifyUrl(src);
          links.push({
            label: 'Anime3rb ' + label, url: src, kind: kind === 'embed' ? 'direct' : kind,
            quality: Number(label.replace(/\D/g, '')) || null,
            headers: { Referer: PLAYER_BASE, 'User-Agent': USER_AGENT }, serverCode: 'ANIME3RB'
          });
        }
      }
      if (!lists) notes.push('صفحة المشغّل لا تحتوي قائمة video_sources (غالبًا تغيّر المشغّل).');
      if (premium) notes.push(`تم تجاهل ${premium} جودة مخصصة للمشتركين (premium).`);
      const seen = new Set();
      return { links: links.filter(l => !seen.has(l.url) && seen.add(l.url)).sort((a, b) => (b.quality || 0) - (a.quality || 0)), notes };
    }
  };
}
