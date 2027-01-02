import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchShieldPolicy, normalizeShieldPolicy, startShieldMonitor } from '../src/shield-monitor.js';

test('normalizes policy values and rejects malformed arrays', () => {
  const policy = normalizeShieldPolicy({
    policy: { enabled: false, emergencyDisabled: false, minimumVersion: '', blockedReleaseIds: ['AZ-2027-001'], blockedBuildIds: 'bad', blockedCertificateSha256: [] },
    updatedAt: '2027-01-02 08:16:07'
  });
  assert.equal(policy.enabled, false);
  assert.deepEqual(policy.blockedReleaseIds, ['AZ-2027-001']);
  assert.deepEqual(policy.blockedBuildIds, []);
  assert.equal(policy.updatedAt, '2027-01-02 08:16:07');
});

test('rejects a response without a policy object', () => {
  assert.throws(() => normalizeShieldPolicy({}), /invalid_shield_policy/);
});

test('requests the read-only policy endpoint', async () => {
  let requestedUrl = '';
  const policy = await fetchShieldPolicy({
    workerUrl: 'https://example.workers.dev/',
    fetchImpl: async url => { requestedUrl = url; return { ok: true, json: async () => ({ policy: { enabled: false } }) }; }
  });
  assert.equal(requestedUrl, 'https://example.workers.dev/v1/shield/policy');
  assert.equal(policy.enabled, false);
});

test('keeps the app unrestricted when the Worker is unavailable', async () => {
  const logs = [];
  const result = await startShieldMonitor({
    fetchImpl: async () => { throw new Error('offline'); },
    logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) }
  });
  assert.deepEqual(result, { status: 'unavailable', mode: 'monitor-only', policy: null });
  assert.equal(logs.length, 1);
});

test('reads an enabled policy without enforcing it', async () => {
  const result = await startShieldMonitor({
    fetchImpl: async () => ({ ok: true, json: async () => ({ policy: { enabled: true, minimumVersion: '9.0.0' } }) }),
    logger: { info() {}, warn() {} }
  });
  assert.equal(result.status, 'available');
  assert.equal(result.mode, 'monitor-only');
  assert.equal(result.policy.minimumVersion, '9.0.0');
});
