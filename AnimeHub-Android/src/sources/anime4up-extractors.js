// sources/anime4up-extractors.js — external player resolvers used by the Anime4up source.
//
// Ported by reading the Anime4up provider of https://github.com/Abodabodd/re-3arabi
// (Anime4up/src/main/kotlin/com/anime4up/UniversalExtractor.kt and anime4up.kt):
//   - ArabicMegaMaxExtractor   -> megamaxLeech()   (Inertia "files/leech/video" + CryptoJS payload)
//   - processMegabox()         -> megaboxMirrors() (Inertia "files/mirror/video")
//   - ArabicVidstackExtractor  -> vidstack()       (/api/v1/video?id= + AES-CBC)
//   - ArabicVoeExtractor       -> voe()
//   - ArabicOkRuExtractor      -> okRu()
// Ouqload has no extractor anywhere in that repository, so it is reported as unsupported and is
// never guessed. No challenge (Cloudflare) is solved or bypassed: a blocked host becomes a note.
//
// Every resolver returns real media URLs (HLS playlists or files) or nothing. A player HTML page is
// never returned as a playable link.
import { SourceError } from './http.js';

export const PLAYER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
// Constants copied verbatim from the reference implementation.
const LEECH_KEY = 'k7v2m4x9bqwpnj6t';
const VIDSTACK_KEY = 'kiemtienmua911ca';
const VIDSTACK_IV = '1234567890oiuytr';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

export const decodeEntities = s => String(s || '')
  .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/gi, '&');

const originOf = url => { try { const u = new URL(url); return u.protocol + '//' + u.host; } catch { return ''; } };
const hostOf = url => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
const asText = data => (typeof data === 'string' ? data : data == null ? '' : JSON.stringify(data));
const asJson = data => (data && typeof data === 'object' ? data : JSON.parse(String(data)));

function fixMediaUrl(raw, origin) {
  const v = String(raw || '').trim();
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  if (v.startsWith('//')) return 'https:' + v;
  if (v.startsWith('/')) return origin + v;
  return '';
}

const hexToBytes = hex => {
  const clean = String(hex || '').trim();
  if (clean.length % 2 || /[^0-9a-f]/i.test(clean)) throw new SourceError('قيمة سداسية غير صالحة');
  return Uint8Array.from({ length: clean.length / 2 }, (_, i) => parseInt(clean.slice(i * 2, i * 2 + 2), 16));
};
const b64ToBytes = b64 => Uint8Array.from(atob(String(b64).replace(/\s+/g, '')), c => c.charCodeAt(0));

// Minimal MD5 (needed only for CryptoJS' EVP_BytesToKey; WebCrypto has no MD5).
export function md5(bytes) {
  const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const len = bytes.length;
  const total = (((len + 8) >>> 6) + 1) << 6;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const bits = len * 8;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, bits >>> 0, true);
  view.setUint32(total - 4, Math.floor(bits / 4294967296), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;
  for (let off = 0; off < total; off += 64) {
    const M = Array.from({ length: 16 }, (_, i) => view.getUint32(off + i * 4, true));
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + rotl(F, S[(i >> 4) * 4 + (i % 4)])) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16), ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => ov.setUint32(i * 4, v, true));
  return out;
}

async function aesCbcDecrypt(subtle, keyBytes, iv, cipher) {
  if (!subtle) throw new SourceError('WebCrypto غير متوفر على هذا الجهاز.');
  const key = await subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  return dec.decode(await subtle.decrypt({ name: 'AES-CBC', iv }, key, cipher));
}

// CryptoJS "Salted__" JSON form: { ct: base64, iv: hex, s: hex }, key/IV chain from EVP_BytesToKey(MD5).
async function decryptCryptoJs(subtle, json, passphrase) {
  const obj = JSON.parse(json);
  const ct = b64ToBytes(obj.ct), iv = hexToBytes(obj.iv), salt = hexToBytes(obj.s);
  const pass = enc.encode(passphrase);
  let derived = new Uint8Array(0), block = new Uint8Array(0);
  while (derived.length < 48) {
    const input = new Uint8Array(block.length + pass.length + salt.length);
    input.set(block); input.set(pass, block.length); input.set(salt, block.length + pass.length);
    block = md5(input);
    const next = new Uint8Array(derived.length + block.length);
    next.set(derived); next.set(block, derived.length);
    derived = next;
  }
  return aesCbcDecrypt(subtle, derived.slice(0, 32), iv, ct);
}

function inertiaVersion(html) {
  const script = String(html).match(/<script\b[^>]*\bdata-page\s*=\s*["']app["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
  const attr = String(html).match(/\bid\s*=\s*["']app["'][^>]*\bdata-page\s*=\s*"([^"]*)"/i)?.[1]
    || String(html).match(/\bdata-page\s*=\s*"([^"]*)"[^>]*\bid\s*=\s*["']app["']/i)?.[1];
  for (const raw of [script && script.trim(), attr && decodeEntities(attr)]) {
    if (!raw) continue;
    try { const v = JSON.parse(raw).version; if (v) return String(v); } catch {}
  }
  return '';
}

function heightOf(text) {
  const p = String(text || '').match(/(?<![0-9])(\d{3,4})\s*p(?![a-z])/i)?.[1];
  const n = p ? Number(p) : Number(String(text || '').match(/(?<![0-9a-z])(2160|1440|1080|720|480|360|240)(?![0-9a-z])/i)?.[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function createPlayerResolver({ http, subtle = globalThis.crypto?.subtle } = {}) {
  const get = (url, headers = {}) => http.get(url, { headers: { 'User-Agent': PLAYER_UA, ...headers } });
  const post = (url, headers, body) => http.post(url, { headers: { 'User-Agent': PLAYER_UA, ...headers }, body });
  const docHeaders = referer => ({ Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', ...(referer ? { Referer: referer } : {}) });
  const streamHeaders = origin => ({ Referer: origin + '/', Origin: origin, 'User-Agent': PLAYER_UA });

  const serverCodeForLabel = label => {
    const value = String(label || '').toLowerCase();
    if (/megamax|share4max/.test(value)) return 'MEGA';
    if (/(^|\\b)voe(?:\\.sx)?\\b/.test(value)) return 'VOE';
    if (/streamwish/.test(value)) return 'STREAMWISH';
    if (/vidhide|vid\\.hide/.test(value)) return 'VIDHIDE';
    if (/pixeldrain/.test(value)) return 'PD';
    if (/mediafire/.test(value)) return 'MF';
    if (/gofile/.test(value)) return 'GOFILE';
    return 'ANIME4UP';
  };
  const mk = (label, url, kind, quality, headers, serverCode) => ({
    label, url, kind, quality: quality || null, headers,
    serverCode: serverCode || serverCodeForLabel(label)
  });
  function push(out, label, rawUrl, kind, quality, headers) {
    if (!/^https:\/\//i.test(rawUrl || '')) { out.notes.push(label + ': تم تجاهل رابط وسائط غير مشفّر (HTTP).'); return; }
    if (out.links.some(l => l.url === rawUrl)) return;
    out.links.push(mk(label, rawUrl, kind, quality, headers));
  }

  // ---------- Vidstack family (RPMShare / UPNShare / StreamP2P) ----------
  async function vidstack(url, label, out) {
    const afterHash = url.includes('#') ? url.slice(url.lastIndexOf('#') + 1) : '';
    let id = afterHash.split('/').pop().split('&')[0].split('?')[0].trim();
    if (!id) {
      const path = url.split('?')[0].split('#')[0].replace(/\/+$/, '');
      const last = path.slice(path.lastIndexOf('/') + 1);
      if (last && !last.includes('.')) id = last;
    }
    if (!id) { out.notes.push(label + ': لم أجد معرّف الفيديو في الرابط.'); return; }
    const host = hostOf(url), fromUrl = originOf(url);
    const origins = [...new Set([
      fromUrl,
      host.includes('rpmplay') ? 'https://megamax.rpmplay.me' : '',
      host.includes('uns.bio') ? 'https://megamax.uns.bio' : '',
      host.includes('strp2p') ? 'https://megamax.strp2p.site' : '',
      host.includes('upns.one') ? 'https://tuktuk.upns.one' : ''
    ].filter(Boolean))];
    for (const origin of origins) {
      let reply;
      try { reply = await get(`${origin}/api/v1/video?id=${encodeURIComponent(id)}`, { Referer: origin + '/', Origin: origin, Accept: '*/*' }); } catch { continue; }
      if (reply.status < 200 || reply.status > 299) continue;
      const hex = asText(reply.data).trim().replace(/^"|"$/g, '').replace(/\s+/g, '');
      if (hex.length < 32 || hex.length % 2 || hex.startsWith('{') || /[^0-9a-f]/i.test(hex)) continue;
      let json;
      try { json = JSON.parse(await aesCbcDecrypt(subtle, enc.encode(VIDSTACK_KEY), enc.encode(VIDSTACK_IV), hexToBytes(hex))); } catch { continue; }
      const urls = new Set();
      const add = v => { const f = fixMediaUrl(v, origin); if (f) urls.add(f); };
      for (const key of ['cfNative', 'source', 'cf', 'streams']) {
        const node = json?.[key];
        if (typeof node === 'string') add(node);
        else if (Array.isArray(node)) node.forEach(item => typeof item === 'string' ? add(item) : add(item?.file || item?.url));
        else if (node && typeof node === 'object') Object.values(node).forEach(v => add(typeof v === 'string' ? v : ''));
      }
      if (urls.size) { for (const u of urls) push(out, label, u, 'hls', null, streamHeaders(origin)); return; }
    }
    out.notes.push(label + ': لم يُرجع المشغّل أي رابط وسائط (id=' + id + ').');
  }

  // ---------- MegaMax leech pages (/e/<id> HLS, /d/<id> direct files) ----------
  async function megamaxLeech(url, label, referer, out) {
    const hash = url.match(/\/(?:iframe|d|download|e|f|mirror|file)\/([A-Za-z0-9_-]+)/)?.[1];
    if (!hash) { out.notes.push(label + ': لم أجد معرّف الملف في رابط MegaMax.'); return; }
    const origin = originOf(url), ref = referer || origin + '/';
    const before = out.links.length;
    try {
      const page = http.requireOk(await get(`${origin}/e/${hash}`, docHeaders(ref)), 'صفحة ' + label);
      const version = inertiaVersion(asText(page.data));
      if (!version) throw new SourceError('لم أجد إصدار Inertia.');
      const partial = http.requireOk(await get(`${origin}/e/${hash}`, {
        Accept: 'text/html, application/xhtml+xml', 'X-Requested-With': 'XMLHttpRequest', 'X-Inertia': 'true', 'X-Inertia-Version': version,
        'X-Inertia-Partial-Component': 'files/leech/video', 'X-Inertia-Partial-Data': 'streams,subtitles', Referer: `${origin}/e/${hash}`
      }), 'بيانات ' + label);
      const raw = asJson(partial.data)?.props?.streams?.data;
      const dataRaw = typeof raw === 'string' ? raw : raw == null ? '' : JSON.stringify(raw);
      if (!dataRaw) throw new SourceError('لا توجد مصادر في الرد.');
      const plain = (dataRaw.includes('"ct"') ? await decryptCryptoJs(subtle, dataRaw, LEECH_KEY) : dataRaw).trim();
      const parsed = JSON.parse(plain);
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        const file = fixMediaUrl(item?.file || item?.url, origin);
        if (!file) continue;
        const q = heightOf(item.label) || heightOf(file);
        const title = item.label ? `${label} (${item.label})` : label;
        const isHls = file.includes('.m3u8') || /mpegurl/i.test(item.type || '');
        push(out, title, file, isHls ? 'hls' : 'direct', q, streamHeaders(origin));
      }
    } catch (error) { out.notes.push(`${label}: تعذر استخراج HLS (${error.message || error}).`); }
    // Direct MP4 attachments (/d/<id>), as in extractLeechDirectMp4.
    try {
      const page = await get(`${origin}/d/${hash}`, docHeaders(ref));
      if (page.status >= 200 && page.status < 300) {
        const html = asText(page.data);
        const attr = html.match(/\bid\s*=\s*["']app["'][^>]*\bdata-page\s*=\s*"([^"]*)"/i)?.[1] || html.match(/\bdata-page\s*=\s*"([^"]*)"[^>]*\bid\s*=\s*["']app["']/i)?.[1];
        const pageJson = attr ? JSON.parse(decodeEntities(attr)) : null;
        for (const att of pageJson?.props?.attachments || []) {
          if (!att?.hashId) continue;
          const reply = await post(`${origin}/d/${hash}`, {
            Accept: 'text/html, application/xhtml+xml', 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Inertia': 'true',
            'X-Inertia-Version': String(pageJson.version || ''), 'X-Inertia-Partial-Component': 'files/leech/download', 'X-Inertia-Partial-Data': 'download',
            Origin: origin, Referer: `${origin}/d/${hash}`
          }, JSON.stringify({ attach: att.hashId }));
          if (reply.status < 200 || reply.status > 299) continue;
          const direct = asJson(reply.data)?.props?.download?.data?.url;
          if (/^https?:\/\//i.test(direct || '')) {
            const lbl = att.label || att.resolution || '';
            push(out, `${label} Direct${lbl ? ' (' + lbl + ')' : ''}`, direct, 'direct', heightOf(lbl), { Referer: origin + '/', 'User-Agent': PLAYER_UA });
          }
        }
      }
    } catch { /* direct downloads are optional */ }
    if (out.links.length === before && !out.notes.some(n => n.startsWith(label))) out.notes.push(label + ': لم أجد روابط وسائط.');
  }

  // ---------- Megabox / share4max mirror list ----------
  async function megaboxMirrors(url, referer) {
    const page = http.requireOk(await get(url, docHeaders(referer)), 'صفحة المرايا');
    const version = inertiaVersion(asText(page.data));
    if (!version) return [];
    const reply = http.requireOk(await get(url, {
      Referer: referer, 'X-Inertia': 'true', 'X-Inertia-Partial-Component': 'files/mirror/video', 'X-Inertia-Partial-Data': 'streams',
      'X-Inertia-Version': version, 'X-Requested-With': 'XMLHttpRequest'
    }), 'قائمة المرايا');
    const mirrors = [];
    for (const q of asJson(reply.data)?.props?.streams?.data || []) {
      const height = Number(String(q.resolution || '').split('x')[1]) || heightOf(q.label);
      for (const m of q.mirrors || []) {
        const link = String(m?.link || '').trim();
        if (!link) continue;
        mirrors.push({ url: link.startsWith('//') ? 'https:' + link : link, driver: m.driver || '', quality: height || null });
      }
    }
    return mirrors;
  }

  // ---------- VOE ----------
  function decodeVoe(input) {
    const rot = String(input).replace(/[a-zA-Z]/g, c => { const b = c <= 'Z' ? 65 : 97; return String.fromCharCode((c.charCodeAt(0) - b + 13) % 26 + b); });
    let cleaned = rot;
    for (const m of ['@$', '^^', '~@', '%?', '*~', '!!', '#&']) cleaned = cleaned.split(m).join('');
    const step1 = atob(cleaned);
    let shifted = '';
    for (let i = 0; i < step1.length; i++) shifted += String.fromCharCode(step1.charCodeAt(i) - 3);
    const reversed = [...shifted].reverse().join('');
    const bytes = Uint8Array.from(atob(reversed), c => c.charCodeAt(0));
    return JSON.parse(dec.decode(bytes));
  }
  async function voe(url, label, referer, out) {
    const base = originOf(url);
    const id = url.match(/voe\.[a-z0-9.-]+\/([A-Za-z0-9]+)/i)?.[1];
    let current = url.includes('/e/') ? url : id ? `${base}/e/${id}` : url;
    let html = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = http.requireOk(await get(current, docHeaders(referer || base + '/')), 'صفحة ' + label);
      current = res.url || current;
      html = asText(res.data);
      const redirect = html.match(/window\.location(?:\.href)?\s*=\s*['"](https?:\/\/[^'"]+)['"]/)?.[1];
      if (redirect && redirect !== current) current = redirect; else break;
    }
    const origin = originOf(current) || base;
    const headers = streamHeaders(origin);
    const payload = html.match(/<script[^>]*type=["']application\/json["'][^>]*>\s*\[\s*"([^"]+)"\s*\]\s*<\/script>/i)?.[1];
    if (payload) {
      let decoded = null;
      try { decoded = decodeVoe(payload); } catch {}
      const hls = typeof decoded?.source === 'string' && decoded.source.startsWith('http') ? decoded.source : '';
      const mp4 = typeof decoded?.direct_access_url === 'string' && decoded.direct_access_url.startsWith('http') ? decoded.direct_access_url : '';
      if (hls) { push(out, label, hls, 'hls', null, headers); return; }
      if (mp4) { push(out, `${label} [MP4]`, mp4, 'direct', 720, headers); return; }
    }
    const legacy = html.match(/['"]hls['"]\s*:\s*['"]([^'"]+)['"]/)?.[1];
    if (legacy) {
      let hls = legacy;
      if (!hls.startsWith('http')) { try { hls = dec.decode(b64ToBytes(legacy)); } catch { hls = ''; } }
      if (hls.startsWith('http')) { push(out, label, hls, 'hls', null, headers); return; }
    }
    out.notes.push(label + ': صفحة VOE لم تُظهر رابط وسائط (قد يكون الفيديو محذوفًا أو تغيّر تشفير الصفحة).');
  }

  // ---------- OK.ru ----------
  const OK_QUALITY = { mobile: 144, lowest: 240, low: 360, sd: 480, hd: 720, full: 1080, quad: 1440, ultra: 2160 };
  async function okRu(url, label, out) {
    const embed = url.replace('/video/', '/videoembed/');
    const res = http.requireOk(await get(embed, { Referer: 'https://ok.ru/', Accept: 'text/html,*/*' }), 'صفحة ' + label);
    const html = asText(res.data);
    const raw = html.match(/\bdata-options\s*=\s*"([^"]*)"/i)?.[1] ?? html.match(/\bdata-options\s*=\s*'([^']*)'/i)?.[1];
    if (!raw) { out.notes.push(label + ': لم أجد data-options في صفحة OK.ru (قد يكون الفيديو محذوفًا أو محجوبًا).'); return; }
    let meta;
    try {
      const flashvars = JSON.parse(decodeEntities(raw)).flashvars;
      meta = typeof flashvars?.metadata === 'string' ? JSON.parse(flashvars.metadata) : flashvars?.metadata;
    } catch { meta = null; }
    if (!meta) { out.notes.push(label + ': تعذر قراءة metadata من OK.ru.'); return; }
    const headers = { Referer: 'https://ok.ru/', 'User-Agent': PLAYER_UA };
    const hls = meta.hlsManifestUrl || meta.hlsMasterPlaylistUrl || '';
    if (/^https?:\/\//.test(hls)) push(out, label, hls, 'hls', null, headers);
    for (const v of Array.isArray(meta.videos) ? meta.videos : []) {
      if (!/^https?:\/\//.test(v?.url || '')) continue;
      const name = String(v.name || '').trim();
      push(out, `${label} [${name}]`, v.url, 'direct', OK_QUALITY[name.toLowerCase()] || heightOf(name), headers);
    }
    if (!out.links.length) out.notes.push(label + ': OK.ru لم يُرجع أي رابط وسائط.');
  }

  // Static HTML5 media extraction for hosts whose public page exposes a direct source.
  // Never execute player scripts or treat an iframe/page URL as a playable stream.
  function staticMediaCandidates(html, pageUrl) {
    const raw = [], source = String(html || '');
    const add = value => { const v = decodeEntities(String(value || '').replace(/\\\//g, '/').trim()); if (v) raw.push(v); };
    for (const m of source.matchAll(/<(?:video|source)\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) add(m[1] || m[2] || m[3]);
    for (const m of source.matchAll(/\b(?:file|src|source|hls|mp4)\s*[:=]\s*["'](https?:\/\/[^"']+|\/[^"']+)["']/gi)) add(m[1]);
    const out = [], seen = new Set();
    for (const value of raw) {
      let u; try { u = new URL(value, pageUrl); } catch { continue; }
      if (u.protocol !== 'https:' || u.username || u.password || !/\.(?:m3u8|mp4|m4v|webm)(?:$|[?#])/i.test(u.href)) continue;
      if (!seen.has(u.href)) { seen.add(u.href); out.push(u.href); }
    }
    return out;
  }
  async function staticHostPlayer(url, label, referer, out) {
    const response = await get(url, docHeaders(referer || originOf(url) + '/'));
    if (response.status < 200 || response.status > 299) { out.notes.push(label + ': صفحة المشغّل أعادت HTTP ' + response.status + '.'); return; }
    const pageUrl = response.url || url, origin = originOf(pageUrl);
    const candidates = staticMediaCandidates(asText(response.data), pageUrl);
    for (const media of candidates) push(out, label, media, /\.m3u8(?:$|[?#])/i.test(media) ? 'hls' : 'direct', heightOf(media), streamHeaders(origin));
    if (!candidates.length) out.notes.push(label + ': لم يظهر رابط وسائط مباشر في HTML؛ صفحة المشغّل وحدها ليست رابط فيديو.');
  }

  // ---------- Anime4up's own VnxPlayer page (kept from the previous implementation) ----------
  async function vnxPlayer(url, label, referer, out) {
    const embed = http.requireOk(await get(url, docHeaders(referer)), 'صفحة مشغّل ' + label);
    const data = asText(embed.data);
    const stream = data.match(/\blet\s+streamUrl\s*=\s*["']([^"']+)["']/i)?.[1]
      || data.match(/["'](?:file|src)["']\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i)?.[1];
    let resolved = '';
    try { resolved = stream ? new URL(stream.replace(/\\\//g, '/'), url).href : ''; } catch {}
    if (resolved && /\.(m3u8|mp4|webm)(?:$|[?#])/i.test(resolved)) {
      const origin = originOf(url);
      push(out, label, resolved, /\.m3u8(?:$|[?#])/i.test(resolved) ? 'hls' : 'direct', null, streamHeaders(origin));
    } else out.notes.push(`${label}: مشغّل ${hostOf(url)} غير مدعوم (لا يوجد مستخرج له في التنفيذ المرجعي).`);
  }

  const HOST_RULES = [
    ['vidstack', /(rpmplay|rpmshare|upnshare|upns\.|uns\.bio|strp2p|p2pstream|streamp2p)/],
    ['leech', /(megamax|share4max)/],
    ['voe', /(^|\.)voe\.[a-z]/],
    ['okru', /(^|\.)ok\.ru$|odnoklassniki/],
    ['ouqload', /(ouqload|oqload)/]
,
    ['static-host', /(krakenfiles|mp4upload|lulustream|streamhg|streamwish|mixdrop|earnvids|morencius)/]  ];
  const LABEL_RULES = [
    ['vidstack', /(rpmshare|upnshare|upns|streamp2p|p2pstream)/],
    ['leech', /(megamax|share4max)/],
    ['voe', /^voe\b/],
    ['okru', /^ok(\.ru)?$|odnoklassniki/],
    ['ouqload', /(ouqload|oqload)/]
,
    ['static-host', /(krakenfiles|mp4upload|lulustream|streamhg|streamwish|mixdrop|earnvids|morencius)/]  ];
  function classify(host, label) {
    for (const [type, re] of HOST_RULES) if (re.test(host)) return type;
    const l = String(label || '').toLowerCase().trim();
    for (const [type, re] of LABEL_RULES) if (re.test(l)) return type;
    return 'generic';
  }

  async function dispatch(target, label, referer, out, seen) {
    if (seen.has(target)) return;
    seen.add(target);
    let parsed;
    try { parsed = new URL(target); } catch { out.notes.push(label + ': رابط غير صالح.'); return; }
    if (/\.(m3u8|mp4|webm|m4v)(?:$|\/)/.test(parsed.pathname.toLowerCase())) {
      push(out, label, parsed.href, /\.m3u8(?:$|\/)/i.test(parsed.pathname) ? 'hls' : 'direct', null, { Referer: referer || parsed.origin + '/', 'User-Agent': PLAYER_UA });
      return;
    }
    const type = classify(parsed.hostname.toLowerCase(), label);
    const playerLabel = type === 'voe' ? 'Voe.sx' : type === 'leech' ? 'MegaMax' : label;
    try {
      if (type === 'vidstack') await vidstack(parsed.href, playerLabel, out);
      else if (type === 'leech') await megamaxLeech(parsed.href, playerLabel, referer, out);
      else if (type === 'voe') await voe(parsed.href, playerLabel, referer, out);
      else if (type === 'okru') await okRu(parsed.href, label, out);
      else if (type === 'ouqload') out.notes.push(`${label}: Ouqload غير مدعوم — لا يوجد مستخرج له في المستودع المرجعي، ولم أخترع واحدًا.`);
      else if (type === 'static-host') await staticHostPlayer(parsed.href, label, referer, out);
      else await vnxPlayer(parsed.href, label, referer, out);
    } catch (error) { out.notes.push(`${label}: ${error.message || 'تعذر استخراج رابط التشغيل.'}`); }
  }

  // Entry point: one server URL taken from the episode page -> real media links (or notes).
  async function resolve(target, { label = 'Anime4up', referer = '' } = {}) {
    const out = { links: [], notes: [] };
    const seen = new Set();
    if (/share4max|megamax/i.test(target)) {
      let mirrors = [];
      try { mirrors = await megaboxMirrors(target, referer); } catch (error) { out.notes.push(`${label}: تعذر جلب المرايا (${error.message || error}).`); }
      if (mirrors.length) {
        for (const m of mirrors) {
          const sub = { links: [], notes: [] };
          await dispatch(m.url, m.driver || label, target, sub, seen);
          for (const link of sub.links) { if (!link.quality && m.quality) link.quality = m.quality; link.label = m.driver ? `${label} · ${link.label}` : link.label; }
          out.links.push(...sub.links); out.notes.push(...sub.notes);
        }
        return out;
      }
      // No mirror list: the URL itself may be a MegaMax leech page (the reference routes such hosts there).
      await dispatch(target, label, referer, out, seen);
      return out;
    }
    await dispatch(target, label, referer, out, seen);
    return out;
  }

  return { resolve, decodeVoe };
}