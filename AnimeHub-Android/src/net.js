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
      error.retryAfter = Number(response.headers?.get?.('retry-after')) || 0;
      error.body = body.slice(0, 300);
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
