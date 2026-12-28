// sources/animewitcher.js — AnimeWitcher server resolver for PD, MF and MF2. Independent of the others.
//
// The server list itself still comes from server/animewitcher.js (Firestore/Algolia, cached by the
// Worker). This module turns one published server link into the final playable link:
//   PD       -> pixeldrain file API URL (direct media)
//   MF, MF2  -> MediaFire page -> download button -> downloadNNNN.mediafire.com (direct media)
// MF and MF2 are separate server codes and never replace each other, even when they share a URL.
// Flow credited to the Animewitcher provider in Abodabodd/re-3arabi (adapted, no code copied).
import { resolveMediaFireUrl } from '../mediafire-resolver.js';
import { SourceError } from './http.js';

const PIXELDRAIN = /(^|\.)pixeldrain\.(com|net|dev)$/i;
export const SUPPORTED = Object.freeze(['PD', 'MF', 'MF2']);

export function pixeldrainDirect(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { return ''; }
  if (url.protocol !== 'https:' || url.username || url.password || !PIXELDRAIN.test(url.hostname)) return '';
  const id = url.pathname.match(/^\/(?:u|api\/file)\/([A-Za-z0-9_-]+)\/?$/)?.[1];
  return id ? `${url.origin}/api/file/${id}` : '';
}

export function createAnimeWitcher({ request }) {
  // mediafire-resolver asks for (url, { timeoutMs }); adapt it to the shared request contract.
  const mediaFireRequest = url => request({ method: 'GET', url, headers: { Accept: 'text/html,application/xhtml+xml' }, followRedirects: true });
  return {
    id: 'animewitcher',
    // server: { serverType, originalUrl, quality }
    async resolve(server) {
      const code = String(server?.serverType || '').toUpperCase();
      if (!SUPPORTED.includes(code)) throw new SourceError('نوع السيرفر غير مدعوم: ' + code);
      const original = String(server.originalUrl || '');
      const url = code === 'PD' ? pixeldrainDirect(original) : await resolveMediaFireUrl(original, { request: mediaFireRequest });
      if (!url) throw new SourceError('رابط ' + code + ' غير صالح');
      if (/\.(zip|rar|7z)$/i.test(new URL(url).pathname)) throw new SourceError('الملف أرشيف مضغوط وليس فيديو');
      return { label: `${code} ${server.quality || ''}`.trim(), url, kind: 'direct', quality: Number(String(server.quality || '').replace(/\D/g, '')) || null, headers: {}, serverCode: code };
    }
  };
}
