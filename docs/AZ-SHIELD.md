# AZ Shield — implementation plan

AZ Shield is the server-enforced release-policy gate for AnimeZenKora. The project distributes APK files directly and does not depend on Google Play.

## Security boundary

The Cloudflare Worker is authoritative. The Android UI is never the security boundary. Protected link endpoints must reject requests unless the server has verified the app/release proof for the current request.

A version string, Release ID, Build ID, certificate fingerprint, or boolean sent by the APK is metadata only. None of these values is proof of integrity by itself. Do not accept a client-supplied `integrity=PASS` flag.

## Release identity

Each official build will have:
- human-readable version (for example, `1.6.0`);
- unique Release ID;
- unique Build ID;
- expected Android signing-certificate SHA-256 digest;
- server-side release status (active, blocked, superseded).

## Direct APK distribution mode (selected)

The first supported mode does not require Google Play or Play Integrity. The app reports its version, Release ID, Build ID, and signing-certificate digest; the Worker validates their format and evaluates the D1 release policy.

This mode can centrally retire old, unmodified app releases and block declared release/build identifiers once the route gate is integrated. It is a compatibility/release-control layer, NOT proof that an APK is genuine. A modified APK can patch its checks or forge the metadata. Do not claim that this mode detects every modified APK or makes revocation impossible to bypass.

## Optional stronger attestation

Play Integrity is not part of the selected deployment path. It may be reconsidered only if the distribution model changes and the required Google configuration is available.

## Fail-closed behavior

- Invalid metadata or blocked release: deny protected access once the release-policy route gate is enabled.
- Metadata supplied by a client is forgeable; this mode cannot reliably detect a modified APK.
- Verification service unavailable: do not issue new authorization proofs; return a retryable service error rather than treating the user as malicious.
- Existing proof lifetime is short and bounded.
- Public catalogue/news endpoints are not part of the first protected surface unless separately approved.

## D1 policy

The `az_shield_policy` row is created with enforcement disabled. This is intentional: no live users are blocked until the Android attestation client, server-side verification, protected-route checks, and release signing identity are all deployed and tested.

## Rollout and tests

1. Add policy storage and owner-only administrative API.
2. Configure and test a stable official Android release signing key. Never commit the keystore or passwords.
3. Add a stable release identity to direct APK builds and expose a read-only policy response.
4. Gate episode-server list, resolve, and stream endpoints using the metadata-only release policy, with enforcement initially disabled.
5. Add authenticated owner-only controls for release/build blocking and emergency disable.
6. Test official, old, blocked, malformed, and modified clients; document that a modified client can forge metadata.
7. Enable enforcement only after the official release passes the test matrix and the owner explicitly approves rollout.

## Important limitation

A modified APK may change its displayed version and IDs. Therefore, release metadata alone cannot identify a modified app. In direct APK mode, no server-side verdict can prove that the APK is unmodified using client-reported metadata alone. Stronger attestation would require a separately designed trust mechanism; signing the release or embedding a static secret in the APK does not solve this.

## Read-only policy endpoint

The Worker exposes `GET /v1/shield/policy` as a public, read-only endpoint.
It returns the current D1 policy fields (enabled state, emergency disable,
minimum version, and blocked release/build/certificate lists). It does not
accept policy writes and does not expose D1 credentials or administrative
controls. The default migrated row remains disabled.

This endpoint is only policy distribution. It does not establish APK
authenticity, and no client-side response check can prevent a modified client
from bypassing its own UI. The metadata-only policy gate is now integrated on
the protected episode-server list, resolve, and stream routes. The gate remains
inactive while `enabled=false`.


## Owner-only policy API and dashboard (implemented; deployment pending)

The Worker accepts policy updates only at `PUT /v1/shield/admin/policy`.
The caller must have a valid AnimeZenKora account session, and the session
email must exactly match the server-side `AZ_SHIELD_ADMIN_EMAIL` setting
(case-insensitive). Configure that setting in the Cloudflare Worker environment;
never place it in the APK or a public repository. If it is missing, writes fail
closed with HTTP 503. Signed-in non-owners receive HTTP 403.

The endpoint validates booleans, semantic version text, release/build ID lists,
and SHA-256 certificate fingerprints before updating the single D1 policy row.
It does not change policy unless a valid owner session explicitly sends a PUT.
The Arabic owner dashboard source is available at `docs/az-shield-admin.html`.
It uses the password-based `/v1/auth/login` endpoint, keeps the returned token
in page memory only, reads the public policy endpoint, and submits changes to
the owner-only PUT endpoint. It has not been hosted yet. GitHub Pages is not
enabled for this repository, and the dashboard must not be treated as live.

The dashboard requires an account that can sign in with email and password;
Google-only login is not implemented in this first dashboard version. The
Worker must be configured with `AZ_SHIELD_ADMIN_EMAIL` before owner writes can
succeed. Do not put this value in the repository or APK.

## Current rollout status (2027-01-02)

- Android workflow run #813 completed successfully, including the full test
  suite, build identity injection check, and debug APK build.
- The dashboard source exists but is not hosted.
- `feature/az-shield-enforcement` is a separate branch and is not currently
  included in the `deploy-cache.yml` push branch allowlist. Therefore these
  Worker changes have not been deployed by that workflow.
- No owner email has been configured in the live Worker, no live policy write
  has been made, and policy enforcement remains disabled in production.
- Do not enable enforcement until the Worker deployment, owner authentication,
  and official APK compatibility have been tested end-to-end.
