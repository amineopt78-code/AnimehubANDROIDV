# AZ Shield — implementation plan

AZ Shield is the server-enforced release and app-integrity gate for AnimeZenKora.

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

## Verification flow

1. Android obtains a fresh Play Integrity token using a server-provided nonce/request hash.
2. Android sends the token and release metadata to the Worker.
3. Worker verifies the token with Google's server-side Play Integrity API and checks package name, app recognition, signing certificate digest, version code, request binding, freshness, and replay protections.
4. Worker evaluates the D1 policy: emergency disable, blocked release/build, and minimum supported version.
5. Worker issues a short-lived, request-bound authorization proof only after every required check passes.
6. Protected episode-link read/resolve/stream endpoints validate that proof before returning any link or video bytes.

## Fail-closed behavior

- Invalid proof, blocked release, wrong signature, or stale/replayed proof: deny protected access.
- Verification service unavailable: do not issue new authorization proofs; return a retryable service error rather than treating the user as malicious.
- Existing proof lifetime is short and bounded.
- Public catalogue/news endpoints are not part of the first protected surface unless separately approved.

## D1 policy

The `az_shield_policy` row is created with enforcement disabled. This is intentional: no live users are blocked until the Android attestation client, server-side verification, protected-route checks, and release signing identity are all deployed and tested.

## Rollout and tests

1. Add policy storage and administrative controls.
2. Configure and test a stable official Android release signing key. Never commit the keystore or passwords.
3. Integrate Android Play Integrity and server-side token decoding/verification.
4. Gate episode-server list, resolve, and stream endpoints in the Worker.
5. Add authenticated owner-only controls for release/build blocking and emergency disable.
6. Test official, old, modified/re-signed, replayed-token, and verifier-outage cases.
7. Enable enforcement only after the official release passes the full test matrix.

## Important limitation

A modified APK may change its displayed version and IDs. Therefore, release metadata alone cannot identify a modified app. The integrity verdict must come from Google's server-side verification, and even Play Integrity is a risk signal rather than an absolute guarantee against every attack.
