import test from 'node:test';
import assert from 'node:assert/strict';
import { addShieldIdentityToUrl, getShieldIdentity, shieldHeaders } from '../src/shield-identity.js';

test('adds build identity headers without overwriting caller headers', async () => {
  const headers = await shieldHeaders({ Accept: 'application/json' });
  assert.equal(headers.Accept, 'application/json');
  assert.equal(headers['X-AZ-App-Version'], getShieldIdentity().version);
  assert.equal(headers['X-AZ-Release-Id'], getShieldIdentity().releaseId);
  assert.equal(headers['X-AZ-Build-Id'], getShieldIdentity().buildId);
});

test('adds identity query parameters for native player stream requests', async () => {
  const url = new URL(await addShieldIdentityToUrl('https://example.workers.dev/v1/episode-servers/stream?episode=3'));
  assert.equal(url.searchParams.get('episode'), '3');
  assert.equal(url.searchParams.get('azVersion'), getShieldIdentity().version);
  assert.equal(url.searchParams.get('azReleaseId'), getShieldIdentity().releaseId);
  assert.equal(url.searchParams.get('azBuildId'), getShieldIdentity().buildId);
});
