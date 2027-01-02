import assert from 'node:assert/strict';
import config from '../vite.config.js';

const define = config.define || {};
const version = JSON.parse(define.__AZ_SHIELD_APP_VERSION__ || 'null');
const releaseId = JSON.parse(define.__AZ_SHIELD_RELEASE_ID__ || 'null');
const buildId = JSON.parse(define.__AZ_SHIELD_BUILD_ID__ || 'null');

assert.match(String(version), /^\d{1,4}(?:\.\d{1,4}){1,3}$/);
assert.match(String(releaseId), /^AZ-2027-\d+$/);
assert.match(String(buildId), /^\d+-\d+$/);

console.log(JSON.stringify({
  azShieldBuildIdentity: 'verified',
  appVersion: version,
  releaseId,
  buildId
}, null, 2));
