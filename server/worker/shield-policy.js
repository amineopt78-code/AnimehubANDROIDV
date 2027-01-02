const VERSION = /^\d{1,4}(?:\.\d{1,4}){1,3}$/;
const RELEASE_ID = /^AZ-[A-Z0-9-]{6,48}$/i;
const BUILD_ID = /^[A-Za-z0-9_-]{8,80}$/;
const SHA256 = /^(?:[a-f0-9]{64})$/i;

export function compareVersions(left, right) {
  const a = String(left || '').split('.').map(Number);
  const b = String(right || '').split('.').map(Number);
  if (!VERSION.test(String(left || '')) || !VERSION.test(String(right || ''))) {
    throw new TypeError('Invalid semantic version');
  }
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function normalizeReleaseIdentity(input = {}) {
  const version = String(input.version || '').trim();
  const releaseId = String(input.releaseId || '').trim();
  const buildId = String(input.buildId || '').trim();
  const certificateSha256 = String(input.certificateSha256 || '').replace(/:/g, '').trim().toLowerCase();
  if (!VERSION.test(version)) return { ok: false, reason: 'invalid_version' };
  if (!RELEASE_ID.test(releaseId)) return { ok: false, reason: 'invalid_release_id' };
  if (!BUILD_ID.test(buildId)) return { ok: false, reason: 'invalid_build_id' };
  if (!SHA256.test(certificateSha256)) return { ok: false, reason: 'invalid_certificate_digest' };
  return { ok: true, identity: { version, releaseId, buildId, certificateSha256 } };
}

/**
 * Evaluate a policy only after integrityVerified has been produced by the
 * server-side Play Integrity verifier. Never pass a client-supplied boolean.
 */
export function evaluateShieldPolicy(policy = {}, identityResult, integrityVerified = false) {
  if (!policy.enabled) return { allowed: true, reason: 'shield_disabled' };
  if (policy.emergencyDisabled) return { allowed: false, reason: 'emergency_disabled' };
  if (!identityResult?.ok) return { allowed: false, reason: identityResult?.reason || 'invalid_identity' };

  const identity = identityResult.identity;
  let minimum = String(policy.minimumVersion || '').trim();
  if (minimum) {
    try {
      if (compareVersions(identity.version, minimum) < 0) return { allowed: false, reason: 'version_too_old' };
    } catch {
      return { allowed: false, reason: 'invalid_server_policy' };
    }
  }

  const blockedReleases = new Set(Array.isArray(policy.blockedReleaseIds) ? policy.blockedReleaseIds : []);
  const blockedBuilds = new Set(Array.isArray(policy.blockedBuildIds) ? policy.blockedBuildIds : []);
  const blockedCertificates = new Set((Array.isArray(policy.blockedCertificateSha256) ? policy.blockedCertificateSha256 : []).map(v => String(v).replace(/:/g, '').toLowerCase()));
  if (blockedReleases.has(identity.releaseId)) return { allowed: false, reason: 'release_blocked' };
  if (blockedBuilds.has(identity.buildId)) return { allowed: false, reason: 'build_blocked' };
  if (blockedCertificates.has(identity.certificateSha256)) return { allowed: false, reason: 'certificate_blocked' };
  if (!integrityVerified) return { allowed: false, reason: 'integrity_unverified' };
  return { allowed: true, reason: 'verified' };
}


/**
 * Metadata-only policy for direct APK distribution (no Google Play attestation).
 * This can retire old unmodified clients, but it is NOT proof that an APK is
 * genuine: a modified client can forge these fields. Never describe this as
 * anti-tamper verification.
 */
export function evaluateReleasePolicy(policy = {}, identityResult) {
  if (!policy.enabled) return { allowed: true, reason: 'shield_disabled' };
  if (policy.emergencyDisabled) return { allowed: false, reason: 'emergency_disabled' };
  if (!identityResult?.ok) return { allowed: false, reason: identityResult?.reason || 'invalid_identity' };

  const identity = identityResult.identity;
  const minimum = String(policy.minimumVersion || '').trim();
  if (minimum) {
    try {
      if (compareVersions(identity.version, minimum) < 0) return { allowed: false, reason: 'version_too_old' };
    } catch {
      return { allowed: false, reason: 'invalid_server_policy' };
    }
  }

  const blockedReleases = new Set(Array.isArray(policy.blockedReleaseIds) ? policy.blockedReleaseIds : []);
  const blockedBuilds = new Set(Array.isArray(policy.blockedBuildIds) ? policy.blockedBuildIds : []);
  const blockedCertificates = new Set((Array.isArray(policy.blockedCertificateSha256) ? policy.blockedCertificateSha256 : []).map(v => String(v).replace(/:/g, '').toLowerCase()));
  if (blockedReleases.has(identity.releaseId)) return { allowed: false, reason: 'release_blocked' };
  if (blockedBuilds.has(identity.buildId)) return { allowed: false, reason: 'build_blocked' };
  if (blockedCertificates.has(identity.certificateSha256)) return { allowed: false, reason: 'certificate_blocked' };
  return { allowed: true, reason: 'metadata_policy_allowed' };
}


/** Direct-APK metadata identity. Certificate attestation is intentionally not required. */
export function normalizeDirectReleaseIdentity(input = {}) {
  const version = String(input.version || '').trim();
  const releaseId = String(input.releaseId || '').trim();
  const buildId = String(input.buildId || '').trim();
  const rawCertificate = String(input.certificateSha256 || '').trim();
  const certificateSha256 = rawCertificate.replace(/:/g, '').toLowerCase();
  if (!VERSION.test(version)) return { ok: false, reason: 'invalid_version' };
  if (!RELEASE_ID.test(releaseId)) return { ok: false, reason: 'invalid_release_id' };
  if (!BUILD_ID.test(buildId)) return { ok: false, reason: 'invalid_build_id' };
  if (rawCertificate && !SHA256.test(certificateSha256)) return { ok: false, reason: 'invalid_certificate_digest' };
  return { ok: true, identity: { version, releaseId, buildId, certificateSha256 } };
}
