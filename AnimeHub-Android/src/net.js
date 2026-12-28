export function linkSignals(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    done() { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  };
}

export async function fetchJson(url, { signal, timeoutMs = 15000, ...options } = {}) {
  const link = linkSignals(signal, timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: link.signal });
    const body = await response.text();
    let data = null;
    try { data = JSON.parse(body); } catch {}
    if (!response.ok || !data || typeof data !== 'object') {
      const error = new Error(response.ok ? 'رد غير متوقع من الخادم' : 'HTTP ' + response.status);
      error.status = response.status;
      const header = response.headers?.get?.('retry-after') || '';
      const headerSeconds = Number(header);
      const headerDate = Date.parse(header);
      const fromHeader = Number.isFinite(headerSeconds) && header.trim() !== ''
        ? headerSeconds
        : Number.isFinite(headerDate) ? Math.max(0, (headerDate - Date.now()) / 1000) : 0;
      const details = data?.error?.details || [];
      const retryInfo = Array.isArray(details)
        ? details.find(item => /RetryInfo/.test(String(item?.['@type'] || '')))
        : null;
      const retryText = String(retryInfo?.retryDelay || data?.error?.retryDelay || '');
      const retryMatch = retryText.match(/^(\d+(?:\.\d+)?)s$/);
      const fromBody = retryMatch ? Number(retryMatch[1]) : 0;
      error.retryAfter = Math.max(fromHeader, fromBody);
      error.body = body.slice(0, 1200);
      throw error;
    }
    return data;
  } catch (error) {
    if (link.timedOut()) {
      const timeout = new Error('انتهت المهلة');
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    throw error;
  } finally {
    link.done();
  }
}
