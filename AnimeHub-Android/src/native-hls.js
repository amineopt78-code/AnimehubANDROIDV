// محمّل hls.js يمر عبر شبكة Android الأصلية: لا قيود CORS، ويمكن إرسال Referer وبقية الترويسات.
import { sanitizeHeaders } from './playback.js';
const newStats = () => ({
  aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
  loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 }, buffering: { start: 0, first: 0, end: 0 }
});

// `source` is either a Referer string (legacy) or a full headers map from the resolver.
export function headersFor(source) {
  if (!source) return {};
  if (typeof source === 'string') {
    try { return { Referer: source, Origin: new URL(source).origin }; } catch { return {}; }
  }
  const headers = sanitizeHeaders(source);
  const referer = Object.entries(headers).find(([name]) => /^referer$/i.test(name))?.[1];
  if (referer && !Object.keys(headers).some(name => /^origin$/i.test(name))) {
    try { headers.Origin = new URL(referer).origin; } catch {}
  }
  return headers;
}

// Retry without the headers that identify the page, but keep the rest (e.g. User-Agent).
function withoutPageIdentity(source) {
  if (!source || typeof source === 'string') return {};
  return Object.fromEntries(Object.entries(sanitizeHeaders(source)).filter(([name]) => !/^(referer|origin)$/i.test(name)));
}

// حلقة مباشرة: أسرع بكثير من Uint8Array.from مع دالة، ومقاطع الفيديو بالميغابايتات.
export function decodeBase64(text) {
  const binary = atob(String(text).replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function createNativeLoader(http, referer) { // referer: نص أو خريطة ترويسات
  return class NativeLoader {
    constructor() { this.stats = newStats(); this.context = null; this.cancelled = false; }
    destroy() { this.abort(); }
    abort() { this.cancelled = true; this.stats.aborted = true; }

    load(context, config, callbacks) {
      this.context = context;
      const stats = this.stats;
      const timeout = config.loadPolicy?.maxLoadTimeMs || config.timeout || 30000;
      const binary = context.responseType === 'arraybuffer';
      const range = context.rangeEnd ? { Range: `bytes=${context.rangeStart || 0}-${context.rangeEnd - 1}` } : {};
      stats.loading.start = performance.now();

      const request = headers => http.get({
        url: context.url, headers: { ...headers, ...range }, responseType: binary ? 'arraybuffer' : 'text',
        connectTimeout: timeout, readTimeout: timeout
      });

      (async () => {
        let response = await request(headersFor(referer));
        // بعض الخوادم ترفض الـReferer نفسه، فنجرب بدونه.
        if (Object.keys(headersFor(referer)).length && (response.status === 401 || response.status === 403) && !this.cancelled) response = await request(withoutPageIdentity(referer));
        if (this.cancelled) return;
        if (response.status < 200 || response.status >= 300) {
          callbacks.onError({ code: response.status, text: 'HTTP ' + response.status }, context, null, stats);
          return;
        }
        let data = response.data;
        if (binary) data = decodeBase64(data);
        else if (typeof data !== 'string') data = JSON.stringify(data);
        stats.loaded = stats.total = binary ? data.byteLength : data.length;
        stats.loading.end = performance.now();
        stats.loading.first = stats.loading.start + 1;
        stats.bwEstimate = stats.loaded * 8000 / Math.max(1, stats.loading.end - stats.loading.first);
        callbacks.onProgress?.(stats, context, data, null);
        callbacks.onSuccess({ url: response.url || context.url, data, code: response.status }, stats, context, null);
      })().catch(error => {
        if (!this.cancelled) callbacks.onError({ code: 0, text: String(error?.message || error) }, context, null, stats);
      });
    }

    getCacheAge() { return null; }
    getResponseHeader() { return null; }
  };
}
