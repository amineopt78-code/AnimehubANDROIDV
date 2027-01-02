// Shared release metadata for Worker API requests and native player stream URLs.
const IDENTITY = Object.freeze({
  version: typeof __AZ_SHIELD_APP_VERSION__ !== 'undefined' ? __AZ_SHIELD_APP_VERSION__ : '1.0.0',
  releaseId: typeof __AZ_SHIELD_RELEASE_ID__ !== 'undefined' ? __AZ_SHIELD_RELEASE_ID__ : 'AZ-LOCAL-DEV',
  buildId: typeof __AZ_SHIELD_BUILD_ID__ !== 'undefined' ? __AZ_SHIELD_BUILD_ID__ : 'local-build-0001'
});

export function shieldHeaders(extra = {}) {
  return {
    ...extra,
    'X-AZ-App-Version': IDENTITY.version,
    'X-AZ-Release-Id': IDENTITY.releaseId,
    'X-AZ-Build-Id': IDENTITY.buildId
  };
}

export function addShieldIdentityToUrl(input) {
  const url = new URL(input);
  url.searchParams.set('azVersion', IDENTITY.version);
  url.searchParams.set('azReleaseId', IDENTITY.releaseId);
  url.searchParams.set('azBuildId', IDENTITY.buildId);
  return url.href;
}

export function getShieldIdentity() { return { ...IDENTITY }; }
