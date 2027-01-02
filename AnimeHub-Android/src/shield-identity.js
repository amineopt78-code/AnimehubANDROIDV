import { Capacitor, registerPlugin } from '@capacitor/core';

const NativeAZShieldIdentity = registerPlugin('AZShieldIdentity');
const IDENTITY = Object.freeze({
  version: typeof __AZ_SHIELD_APP_VERSION__ !== 'undefined' ? __AZ_SHIELD_APP_VERSION__ : '1.0.0',
  releaseId: typeof __AZ_SHIELD_RELEASE_ID__ !== 'undefined' ? __AZ_SHIELD_RELEASE_ID__ : 'AZ-LOCAL-DEV',
  buildId: typeof __AZ_SHIELD_BUILD_ID__ !== 'undefined' ? __AZ_SHIELD_BUILD_ID__ : 'local-build-0001'
});

let certificatePromise;
export async function getSigningCertificateSha256() {
  if (!Capacitor.isNativePlatform()) return '';
  if (!certificatePromise) {
    certificatePromise = NativeAZShieldIdentity.getSigningCertificateSha256()
      .then(result => String(result?.certificateSha256 || '').trim())
      .catch(error => {
        certificatePromise = undefined;
        throw error;
      });
  }
  return certificatePromise;
}

export async function shieldHeaders(extra = {}) {
  const certificateSha256 = await getSigningCertificateSha256();
  return {
    ...extra,
    'X-AZ-App-Version': IDENTITY.version,
    'X-AZ-Release-Id': IDENTITY.releaseId,
    'X-AZ-Build-Id': IDENTITY.buildId,
    ...(certificateSha256 ? { 'X-AZ-Certificate-SHA256': certificateSha256 } : {})
  };
}

export async function addShieldIdentityToUrl(input) {
  const url = new URL(input);
  url.searchParams.set('azVersion', IDENTITY.version);
  url.searchParams.set('azReleaseId', IDENTITY.releaseId);
  url.searchParams.set('azBuildId', IDENTITY.buildId);
  const certificateSha256 = await getSigningCertificateSha256();
  if (certificateSha256) url.searchParams.set('azCertificateSha256', certificateSha256);
  return url.href;
}

export function getShieldIdentity() { return { ...IDENTITY }; }
