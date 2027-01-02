import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../server/worker/worker.js';

const TOKEN = 'a'.repeat(64);
const OWNER = 'owner@example.test';

async function tokenHash(token) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}

function envFor(email = OWNER) {
  const writes = [];
  const expectedHash = tokenHash(TOKEN);
  return {
    writes,
    AZ_SHIELD_ADMIN_EMAIL: OWNER,
    DB: {
      prepare(sql) {
        let values = [];
        return {
          bind(...args) { values = args; return this; },
          async first() {
            if (sql.includes('FROM user_sessions')) {
              if (values[0] !== await expectedHash) return null;
              return { id: 7, user_id: 'AZ-OWNER', email, username: 'owner', display_name: 'Owner', avatar_url: '', total_watch_seconds: 0 };
            }
            return null;
          },
          async run() { writes.push({ sql, values }); return { success: true }; }
        };
      }
    }
  };
}

function request(token = TOKEN, policy = {}) {
  return new Request('https://worker.test/v1/shield/admin/policy', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ policy: { enabled: true, emergencyDisabled: false, minimumVersion: '1.0.0', blockedReleaseIds: ['AZ-OLD'], blockedBuildIds: [], blockedCertificateSha256: [], ...policy } })
  });
}

test('AZ Shield admin API rejects requests without a valid session', async () => {
  const response = await worker.fetch(request(''), envFor());
  assert.equal(response.status, 401);
});

test('AZ Shield admin API rejects a signed-in non-owner', async () => {
  const response = await worker.fetch(request(), envFor('not-owner@example.test'));
  assert.equal(response.status, 403);
});

test('AZ Shield owner can update policy with validated fields', async () => {
  const env = envFor();
  const response = await worker.fetch(request(), env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.policy.enabled, true);
  assert.equal(body.policy.blockedReleaseIds[0], 'AZ-OLD');
  assert.equal(env.writes.length, 1);
  assert.match(env.writes[0].sql, /UPDATE az_shield_policy/);
});

test('AZ Shield admin API rejects malformed release identifiers', async () => {
  const response = await worker.fetch(request(TOKEN, { blockedReleaseIds: ['bad value'] }), envFor());
  assert.equal(response.status, 400);
});


test('AZ Shield admin API fails closed when owner email is not configured', async () => {
  const env = envFor();
  delete env.AZ_SHIELD_ADMIN_EMAIL;
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 503);
});
