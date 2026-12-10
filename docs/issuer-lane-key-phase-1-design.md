# Phase 1 issuer and lane keys

**Status** — Design incorporating architecture review and decision 3751. Based on the reviewed
“Phase 1 spec for Ostrom” and “Revoke and expiry” in *Key model for the agent org*.

Ostrom's [shadow identity](platform-capabilities.md#shadow-identity) records attribution while
the existing authorization rules decide the write. A shared Unix socket or service credential
does not establish which lane is calling. Phase 1 proposes an Ostrom issuer and a shared
`lane-key` library so a product can enforce a lane's grant for one audience and action. The
existing [verified-owner boundary](lane-identity-step1-design.md#3-ownership-moves-history-and-om-14-authorization)
continues to govern M4. Phase 1 covers issuer operations and the library. Product routes and
migration, lane isolation, the GitHub App, and infrastructure provisioning are outside this design.

## Authority and issuer custody

- **Owner approval.** The issuer pins the owner's passkey public key. Each `grants.yaml`
  revision requires one verified passkey assertion bound to the exact revision digest, issuer
  and grant approval operation. The issuer checks the expected WebAuthn challenge, relying
  party, origin, and user verification. A Git merge or a write to
  the shadow key registry supplies no grant authority. Rows expire after 30 days, and renewal
  requires a new approved revision.
- **Rollback protection.** Bind revision order to the signed digest. Persist the highest
  activated revision and its digest alongside the active grants and revocations. Accept an exact
  repeat idempotently and reject older revisions or a different digest at the same revision.
  Activation and owner revocation must be durable across restart. Restore earlier grant
  content through a new owner-approved revision.
- **Principal.** Within an issuer, use Ostrom's immutable roster lane slug and an optional
  Worker class from the approved row. Across issuers, the identity is the pair of the unique
  configured `iss` and a collision-free `sub` encoding of the lane and optional class. Display
  names, host placement and T3 thread ownership can change independently. Bind each approved
  lane public key to its exact principal so a class cannot claim the parent lane's grant.
- **Custody.** The design proposes a dedicated, agent-free issuer host on a restricted tailnet
  path. The owner alone controls administration, console and backups, and installs a reviewed
  issuer release by digest. The issuer's Ed25519 private key is generated there, root-owned
  with mode `0400`, supplied to the service through systemd `LoadCredential`, and kept on the
  host. Products receive public keys through `/.well-known/jwks.json` on the configured
  issuer's authenticated tailnet transport. Agent hosts and the Ostrom lane hold no issuer
  signing material.

## Issuance and verification

1. **Sign the issuance request.** For `POST /token`, the compact JWS lane signature binds a versioned issuance
   operation to its issuer, lane, optional class, requested product audience and actions,
   timestamp, nonce and lane key identifier. Verify against the key authorized for that
   principal using the request format below.
   Accept request timestamps within ±60 seconds of the issuer clock, including both endpoints.
   Atomically consume each key and nonce pair across concurrent requests and retain it for two
   minutes across restarts, through the inclusive end of the request's acceptance window.
   After a lost reply, a client can send a freshly signed request with a fresh nonce.
2. **Apply the grant.** Resolve the row from the active approved revision for the exact
   principal and audience. Reject missing, revoked or expired authority and any request whose
   actions exceed the row. Rate-limit per lane across its classes. Return an audience-bound
   EdDSA JWT for the requested action subset with `iss`, `sub`, `aud`, `act`, `iat`, `exp`,
   `jti`, `rev` (the grants revision), `lkid` (the lane key that authenticated issuance)
   and `gid` (the grant row ID), plus the issuer signing key's `kid` in the protected header.
   Set `exp = min(iat + 15 minutes, row expiry)`. Products verify `exp` with the JWT skew
   below and need no grant row data. Product access uses bearer tokens with proof of possession
   deferred beyond Phase 1.
3. **Use one library contract.** TypeScript first, then Rust for Semon. `getToken(aud, actions)`
   reads the lane private key from the encrypted store or a mode-`0600` file. Environment
   variables never carry the key. Cache by principal, audience and requested actions, and replace
   the token starting 60 seconds before expiry. `verify(token, aud, action)` uses the product's
   configured issuer and expected audience and action. Pin EdDSA with Ed25519, resolve the
   protected `kid` from trusted JWKS cached for at most five minutes, and check the signature,
   issuer, audience, action, all required claims and expiration with 30 seconds of JWT clock
   skew, independently of the issuance request timestamp window. Reject tokens and lists signed
   with a `kid` in the product's operator-set `denied_kids`, even if the key is still in trusted JWKS.
   Both libraries agree on validation and denial behavior.
4. **Enforce revocation.** The issuer verifies an owner passkey revocation against its target,
   durably records it, and immediately denies affected issuance. `GET /revoked` serves a signed list
   carrying the active grants `rev`, the signed generation time in Unix milliseconds and entries
   of the form `{type: sub|lkid|gid|jti, id, revoked_at}`. A matching `sub`, `lkid` or `gid`
   denies the token when `revoked_at >= iat`. A matching `jti` always denies. Keep an entry
   on the list for 15 minutes and 30 seconds after `revoked_at`. The issuer continues to
   deny affected issuance durably after list entries age out. A token dated after a
   matching lane, key or row entry passes that verifier rule. That rule gives no permission
   to mint another token through a revoked lane, lane key or grant row.
5. **Refresh revocation state.** Products fetch the signed list every 30 seconds and enforce
   a revocation within 60 seconds when they can reach the issuer. Verify the list signature,
   check that `generation` equals `generated_at` and persist the highest accepted generation
   and its payload digest across restarts. Reject lower generations and a different payload
   at the same generation. Fetching the same list again leaves its age unchanged.
   Deny on missing or invalid revocation state, missing or stale JWKS, unknown `kid` after
   refresh, or any failed token check. If the product cannot obtain a current list, it can
   use the last valid list through five minutes of age, measured from its signed
   generation time. Beyond five minutes, deny all tokens for that issuer. Show the age of
   the last valid list on product health.

Append every issuance, denial, activation and revocation to a local append-only log.
Before returning a token, append the issuance record locally and fail closed if the append
fails. Deliver issuance and denial records to Ostrom's ledger asynchronously with retry.
For owner-initiated activations and revocations, confirm success to the owner only after
both local `fsync` and a durable ledger acknowledgement. Activate a new revision after both
writes succeed. Apply a revocation to local issuance immediately after the local write.
If local persistence fails, fail closed on affected issuance. If ledger delivery fails,
keep the operation unconfirmed and retry delivery. Alert on a backlog. Record the time, operation,
outcome, bounded reason and relevant verified principal, audience,
revision and key or token identifiers. Keep bearer values, private keys, passkey assertions,
signed requests and raw authorization headers out of logs, traces and errors.

## Bootstrap, rotation and recovery

- **Bootstrap and routine rotation.** The owner establishes the passkey trust pin and first
  approved grant revision. Products start with a trusted issuer identity and authenticated
  key distribution path, and deny until both JWKS and the signed revoked list validate.
  For routine signing-key rotation, publish the new public key before first use and retain the
  old public key through the last token expiry plus permitted skew. Enroll replacement lane
  keys through an approved revision and retire the old keys. Replacing the owner passkey pin
  requires the owner at the issuer host console. Record the replacement in the ledger.
- **Lane key loss or compromise.** Revoke the old key and invalidate tokens minted under it.
  Enroll a replacement through owner approval. Until revocation takes effect, possession of
  a lane key allows issuance within that key's active grant and rate limit.
- **Bearer leak.** Revoke the exposed `jti` when known or revoke the affected grant when the
  exposure cannot be narrowed. A copied bearer can be used for its signed audience and
  actions until expiration or until the verifier sees the revocation or fails closed.
- **Issuer key loss or compromise.** Treat key loss as an issuer outage. A compromised signer
  can forge any lane's tokens and, if shared, forge revocation metadata. Stop trusting the
  affected signing key through the products' operator-set `denied_kids` and owner-controlled
  trust recovery. Bootstrap a fresh signer
  and current revocation state before reopening issuance. Routine rotation overlap applies
  only to trusted keys.
- **Outage and rollback.** An unavailable issuer cannot mint tokens. Cached tokens can be
  accepted only while their token validity, JWKS freshness and revocation freshness all
  hold. Restore reviewed software by digest only if it enforces the current trust rules and
  preserves the active revision floor and revocations. After a whole-host restore, keep
  issuance disabled until the owner supplies a verified passkey assertion attesting both
  the current revision digest and full revocation-set digest reconciled from Ostrom's ledger.
  Every owner-confirmed activation and revocation is already durable there. After restoring,
  retry unconfirmed owner actions, including revocations, through the owner operation.
  Tokens minted before a host loss still carry their original expiry. If reconciliation or
  attestation fails, issuance stays disabled.

## Signing formats

The issuance request body, revoked list response body and access token all use compact JWS
([RFC 7515](https://www.rfc-editor.org/rfc/rfc7515)) with EdDSA pinned to Ed25519. The
protected header is the UTF-8 JSON object `{"alg":"EdDSA","kid":"<key id>"}`. Encode
that header and the UTF-8 JSON payload as unpadded base64url segments. The signing input is
the exact ASCII bytes of those two transmitted segments joined by `.`. The last segment
is the unpadded base64url of the 64-byte Ed25519 signature. Verify the transmitted bytes,
then validate the payload for its intended operation.

- **Issuance request.** The lane key signs `{v, op, issuer, lane, class?, audience, actions,
  timestamp, nonce}` with `v: 1` and `op: "issue"`. Omit `class` for a lane request.
  The protected `kid` carries the lane key ID. `timestamp` is an integer Unix second.
- **Revoked list.** The issuer signs `{rev, generation, generated_at, entries}`. Both
  generation fields carry the same integer Unix millisecond. Each `revoked_at` is an
  integer Unix second so it can be compared to token `iat`. The issuer serializes publications
  and refuses to publish unless its clock is strictly later than the last publication and
  the highest generation recorded in the ledger. Record the generation and list payload
  digest durably in the ledger before serving the list so recovery can enforce that floor.
  If a new publication fails, the previous list retains its original freshness deadline.
- **Access token.** The issuer signs the JWT claims defined above. `iat` and `exp` are
  integer Unix seconds.

### Object digests and owner challenges

Compute each object digest as SHA-256 of the UTF-8 [RFC 8785 JCS](https://www.rfc-editor.org/rfc/rfc8785)
bytes. Represent digest fields as 64 lowercase hexadecimal characters.

| Digest | Canonical input |
| --- | --- |
| Grant revision | The complete validated JSON object represented by `grants.yaml`, including `rev` and the `grants` array in document order |
| Revocation target | `{type, id}` for the owner-authorized target. The issuer assigns `revoked_at` when applying the revoke |
| Revocation set | `{entries}` with all durable issuance revocations and token revocations retained in the ledger snapshot, including entries aged out of the published list. Order by `type`, then `id` (both by UTF-16 code units), then numeric `revoked_at` |
| Recovery state | `{revisionDigest, revocationSetDigest}` for the reconciled ledger state |
| Published list | The complete decoded list payload, including its signed generation fields |

Use the raw 32 bytes of SHA-256 over the JCS object `{v, issuer, operation, digest, nonce}`
as the WebAuthn challenge. Set `v` to 1, and `operation` to `activate-revision`, `revoke` or
`restore-issuer` with the corresponding revision, target or recovery digest. The issuer
supplies a fresh unpredictable nonce as unpadded base64url, records the pending operation
and challenge, and accepts it only once for that operation. WebAuthn represents the challenge
as unpadded base64url in `clientDataJSON`. The signed assertion must match the issuer's
pending challenge and pass the owner credential, relying party, origin and user verification checks.

## Pinned agreement fixtures

The [shared JSON fixture](fixtures/issuer-lane-key-phase-1.json) pins synthetic public
keys, a clock, compact JWS strings for tokens, lists and requests, canonical digest and
challenge bytes, and expected outcomes for TypeScript and Rust. Cryptographic validity
is independent of the decision in a case. For example, a valid signature can cover an
expired token or a request outside the timestamp window. The **Issuer fixture signatures**
CI job verifies the 24 valid Ed25519 signatures, rejects two damaged signatures and
checks the two unsupported algorithm examples.
Passkey results in the issuer cases are inputs from the WebAuthn verification boundary.
Fixture signatures use publicly known test seeds. All identities, keys, nonces and
challenge examples are for fixtures only.

The original nine denial classes are covered alongside the review cases.

| Boundary | Fixture |
| --- | --- |
| Product | Expired |
| Product | Wrong audience |
| Product | Wrong action |
| Product | Revoked |
| Product | Stale revocation list |
| Product | Unknown `kid` |
| Issuer | Unapproved revision |
| Issuer | Row expired |
| Issuer | Actions outside the row |
