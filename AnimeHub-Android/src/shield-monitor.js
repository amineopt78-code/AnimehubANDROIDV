const DEFAULT_WORKER_URL = 'https://animehub-cache.amineopt12.workers.dev';

export function normalizeShieldPolicy(payload) {
  const source = payload?.policy;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('invalid_shield_policy');
  const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string').slice(0, 500) : [];
  return {
    enabled: source.enabled === true,
    emergencyDisabled: source.emergencyDisabled === true,
    minimumVersion: typeof source.minimumVersion === 'string' ? source.minimumVersion.slice(0, 32) : '',
    blockedReleaseIds: strings(source.blockedReleaseIds),
    blockedBuildIds: strings(source.blockedBuildIds),
    blockedCertificateSha256: strings(source.blockedCertificateSha256),
    updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : ''
  };
}

export async function fetchShieldPolicy({ workerUrl = DEFAULT_WORKER_URL, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
  const base = String(workerUrl || DEFAULT_WORKER_URL).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(base + '/v1/shield/policy', {
      method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal, cache: 'no-store'
    });
    if (!response?.ok) throw new Error('shield_http_' + (response?.status || 0));
    return normalizeShieldPolicy(await response.json());
  } catch (error) {
    if (controller.signal.aborted) {
      const timeout = new Error('shield_timeout');
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    throw error;
  } finally { clearTimeout(timer); }
}

// Observational only: policy data is read, never enforced against app use or playback.
export async function startShieldMonitor({ workerUrl, fetchImpl, identity = null, logger = console } = {}) {
  try {
    const policy = await fetchShieldPolicy({ workerUrl, fetchImpl });
    logger?.info?.('[AZ Shield] policy loaded; monitor-only mode', {
      identity, enabled: policy.enabled, emergencyDisabled: policy.emergencyDisabled,
      minimumVersion: policy.minimumVersion, updatedAt: policy.updatedAt
    });
    return { status: 'available', mode: 'monitor-only', policy, ...(identity ? { identity } : {}) };
  } catch (error) {
    logger?.warn?.('[AZ Shield] policy unavailable; app remains unrestricted', error?.message || error);
    return { status: 'unavailable', mode: 'monitor-only', policy: null, ...(identity ? { identity } : {}) };
  }
}

if (typeof window !== 'undefined') {
  const identity = {
    version: __AZ_SHIELD_APP_VERSION__,
    releaseId: __AZ_SHIELD_RELEASE_ID__,
    buildId: __AZ_SHIELD_BUILD_ID__
  };
  void startShieldMonitor({ workerUrl: import.meta.env?.VITE_CACHE_WORKER_URL || DEFAULT_WORKER_URL, identity });
}
