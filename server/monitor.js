// قياسات الخادم وآخر الأخطاء، دون أي مفاتيح.
import { readFileSync } from 'node:fs';
import { loadavg, cpus } from 'node:os';

export function redact(text) {
  let out = String(text ?? '');
  for (const [name, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(name) && value && value.length >= 6) out = out.split(value).join('***');
  }
  return out.replace(/(AIza[\w-]{10,}|sk-[\w-]{10,}|[\da-f-]{36}:fx|(Bearer|DeepL-Auth-Key) +\S+)/g, '***').slice(0, 500);
}

function availableMb() {
  try {
    const found = readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/);
    return found ? Math.round(found[1] / 1024) : null;
  } catch { return null; }
}

export function createMonitor({ minFreeMb = 120, memory = availableMb } = {}) {
  const errors = [];
  let active = 0;
  let requests = 0;
  let errorCount = 0;
  let average = null;
  let last = process.cpuUsage();
  let lastAt = Date.now();
  return {
    log(source, message) {
      const entry = { at: new Date().toISOString(), source, message: redact(message) };
      errorCount += 1;
      errors.unshift(entry);
      errors.length = Math.min(errors.length, 30);
      console.error(`[${source}] ${entry.message}`);
    },
    active(n) { active = n; },
    request(ms) { requests += 1; average = average === null ? ms : average * 0.9 + ms * 0.1; },
    underPressure() { const free = memory(); return free !== null && free < minFreeMb; },
    snapshot() {
      const used = process.cpuUsage(last);
      const elapsed = Math.max(1, Date.now() - lastAt);
      last = process.cpuUsage();
      lastAt = Date.now();
      return {
        state: 'running', uptimeSeconds: Math.round(process.uptime()), memoryMb: Math.round(process.memoryUsage().rss / 1048576),
        availableMb: memory(), cpuPercent: Math.round((used.user + used.system) / 10 / elapsed), load: cpus().length ? loadavg()[0] : null,
        activeRequests: active, requests, averageMs: average === null ? null : Math.round(average), errorCount, errors
      };
    }
  };
}
