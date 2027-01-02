import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../server/worker/worker.js';

const VALID = {
  version: '1.0.0',
  releaseId: 'AZ-2027-809',
  buildId: '53277661114-1'
};

function makeEnv(policy = {}) {
  const row = {
    enabled: policy.enabled ? 1 : 0,
    emergency_disabled: policy.emergencyDisabled ? 1 : 0,
    minimum_version: policy.minimumVersion || '',
    policy_json: JSON.stringify({
      blockedReleaseIds: policy.blockedReleaseIds || [],
      blockedBuildIds: policy.blockedBuildIds || [],
      blockedCertificateSha256: policy.blockedCertificateSha256 || []
    }),
    updated_at: 'test'
  };
  return {
    DB: {
      prepare() {
        return {
          async first() { return row; },
          bind() { return this; },
          async all() { return { results: [] }; },
          async run() { return { success: true }; }
        };
      }
    }
  };
}

function witcherRequest(identity = VALID, { headers = true } = {}) {
  const url = new URL('https://worker.test/v1/episode-servers/12345/1');
  if (!headers && identity) {
    url.searchParams.set('azVersion', identity.version);
    url.searchParams.set('azReleaseId', identity.releaseId);
    url.searchParams.set('azBuildId', identity.buildId);
    if (identity.certificateSha256) url.searchParams.set('azCertificateSha256', identity.certificateSha256);
  }
  const requestHeaders = new Headers();
  if (headers && identity) {
    requestHeaders.set('X-AZ-App-Version', identity.version);
    requestHeaders.set('X-AZ-Release-Id', identity.releaseId);
    requestHeaders.set('X-AZ-Build-Id', identity.buildId);
    if (identity.certificateSha256) requestHeaders.set('X-AZ-Certificate-SHA256', identity.certificateSha256);
  }
  return new Request(url, { method: 'GET', headers: requestHeaders });
}

async function statusFor(policy, request) {
  const response = await worker.fetch(request, makeEnv(policy));
  return response;
}

test('Worker policy disabled does not block a request without identity', async () => {
  const response = await statusFor({ enabled: false }, witcherRequest(null));
  assert.notEqual(response.status, 426);
});

test('Worker allows a valid current release under enabled policy', async () => {
  const response = await statusFor({ enabled: true, minimumVersion: '1.0.0' }, witcherRequest());
  assert.notEqual(response.status, 426);
});

test('Worker blocks a revoked release with HTTP 426', async () => {
  const response = await statusFor({ enabled: true, blockedReleaseIds: [VALID.releaseId] }, witcherRequest());
  assert.equal(response.status, 426);
});

test('Worker blocks a revoked build with HTTP 426', async () => {
  const response = await statusFor({ enabled: true, blockedBuildIds: [VALID.buildId] }, witcherRequest());
  assert.equal(response.status, 426);
});

test('Worker blocks versions below the minimum with HTTP 426', async () => {
  const response = await statusFor({ enabled: true, minimumVersion: '1.0.1' }, witcherRequest());
  assert.equal(response.status, 426);
});

test('Worker blocks missing or malformed identity when enabled', async () => {
  const missing = await statusFor({ enabled: true }, witcherRequest(null));
  const malformed = await statusFor({ enabled: true }, witcherRequest({
    version: 'not-a-version', releaseId: VALID.releaseId, buildId: VALID.buildId
  }));
  assert.equal(missing.status, 426);
  assert.equal(malformed.status, 426);
});

test('Worker emergency disable rejects an otherwise valid release', async () => {
  const response = await statusFor({ enabled: true, emergencyDisabled: true }, witcherRequest());
  assert.equal(response.status, 426);
});

test('Witcher-style GET with query identity avoids custom-header preflight', async () => {
  const response = await statusFor(
    { enabled: true, minimumVersion: '1.0.0' },
    witcherRequest(VALID, { headers: false })
  );
  assert.notEqual(response.status, 426);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
});

test('Worker OPTIONS preflight advertises AZ Shield headers', async () => {
  const response = await worker.fetch(new Request('https://worker.test/v1/episode-servers/12345/1', {
    method: 'OPTIONS',
    headers: { 'Origin': 'https://app.test', 'Access-Control-Request-Method': 'GET' }
  }), {});
  assert.equal(response.status, 204);
  const allowed = response.headers.get('Access-Control-Allow-Headers') || '';
  assert.match(allowed, /X-AZ-App-Version/i);
  assert.match(allowed, /X-AZ-Release-Id/i);
  assert.match(allowed, /X-AZ-Build-Id/i);
  assert.match(allowed, /X-AZ-Certificate-SHA256/i);
});


test('Worker blocks a revoked APK signing certificate supplied in GET identity', async () => {
  const fingerprint = 'AF:31:18:CA:D9:C9:7D:CA:51:80:D0:01:2B:99:C8:95:78:C0:1B:E6:4B:05:3B:9D:84:80:41:A9:78:A9:7C:39';
  const response = await statusFor(
    { enabled: true, blockedCertificateSha256: [fingerprint] },
    witcherRequest({ ...VALID, certificateSha256: fingerprint }, { headers: false })
  );
  assert.equal(response.status, 426);
});

test('Worker blocks a revoked APK signing certificate supplied in headers', async () => {
  const fingerprint = 'AF:31:18:CA:D9:C9:7D:CA:51:80:D0:01:2B:99:C8:95:78:C0:1B:E6:4B:05:3B:9D:84:80:41:A9:78:A9:7C:39';
  const response = await statusFor(
    { enabled: true, blockedCertificateSha256: [fingerprint] },
    witcherRequest({ ...VALID, certificateSha256: fingerprint })
  );
  assert.equal(response.status, 426);
});
