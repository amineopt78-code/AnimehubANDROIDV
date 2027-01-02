import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, evaluateReleasePolicy, evaluateShieldPolicy, normalizeReleaseIdentity } from '../../server/worker/shield-policy.js';

const identity = normalizeReleaseIdentity({
  version: '1.6.0',
  releaseId: 'AZ-2027-0016',
  buildId: 'build_20270102_001',
  certificateSha256: 'a'.repeat(64)
});

test('compares dotted versions numerically', () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.6', '1.6.0'), 0);
  assert.equal(compareVersions('1.5.9', '1.6.0'), -1);
});

test('rejects malformed release identity', () => {
  assert.equal(normalizeReleaseIdentity({ version: 'latest' }).ok, false);
  assert.equal(normalizeReleaseIdentity({ version: '1.6', releaseId: 'AZ-2027-0016', buildId: 'short', certificateSha256: 'a'.repeat(64) }).reason, 'invalid_build_id');
});

test('keeps enforcement disabled without blocking current clients', () => {
  assert.deepEqual(evaluateShieldPolicy({ enabled: false }, { ok: false }), { allowed: true, reason: 'shield_disabled' });
});

test('blocks versions below the server minimum', () => {
  assert.equal(evaluateShieldPolicy({ enabled: true, minimumVersion: '1.7.0' }, identity, true).reason, 'version_too_old');
});

test('blocks a specifically revoked build', () => {
  assert.equal(evaluateShieldPolicy({ enabled: true, blockedBuildIds: ['build_20270102_001'] }, identity, true).reason, 'build_blocked');
});

test('fails closed when server-side integrity verification is absent', () => {
  assert.equal(evaluateShieldPolicy({ enabled: true }, identity, false).reason, 'integrity_unverified');
});

test('allows a valid, integrity-verified release under policy', () => {
  assert.deepEqual(evaluateShieldPolicy({ enabled: true, minimumVersion: '1.6.0' }, identity, true), { allowed: true, reason: 'verified' });
});

test('emergency disable overrides an otherwise valid build', () => {
  assert.equal(evaluateShieldPolicy({ enabled: true, emergencyDisabled: true }, identity, true).reason, 'emergency_disabled');
});

test('direct APK policy blocks old versions without claiming integrity verification', () => {
  assert.deepEqual(
    evaluateReleasePolicy({ enabled: true, minimumVersion: '1.7.0' }, identity),
    { allowed: false, reason: 'version_too_old' }
  );
});

test('direct APK policy can revoke a build identifier', () => {
  assert.deepEqual(
    evaluateReleasePolicy({ enabled: true, blockedBuildIds: ['build_20270102_001'] }, identity),
    { allowed: false, reason: 'build_blocked' }
  );
});

test('direct APK policy explicitly allows a valid metadata identity', () => {
  assert.deepEqual(
    evaluateReleasePolicy({ enabled: true, minimumVersion: '1.6.0' }, identity),
    { allowed: true, reason: 'metadata_policy_allowed' }
  );
});
