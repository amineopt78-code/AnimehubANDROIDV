const IDENTITY = Object.freeze({
  version: __AZ_SHIELD_APP_VERSION__,
  releaseId: __AZ_SHIELD_RELEASE_ID__,
  buildId: __AZ_SHIELD_BUILD_ID__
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
