# Phase 1 issuer and lane keys

**Status** — Proposed design incorporating architecture review before implementation. Based on the reviewed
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
  revision requires one verified passkey assertion bound to the exact revision digest. Bind
  approval to the issuer and the grant approval operation. The issuer checks the expected
  WebAuthn challenge, relying party, origin, and user verification. A Git merge or a write to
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

1. **Sign the issuance request.** For `POST /token`, the Ed25519 lane signature binds a versioned issuance
   operation to its issuer, lane, optional class, requested product audience and actions,
   timestamp, nonce and lane key identifier. Verify against the key authorized for that
   principal. Ostrom's shadow signatures already bind an operation to its request bytes,
   timestamp and nonce. Issuance needs a documented signing format shared by both libraries.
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
   carrying the active grants `rev`, generation time, a monotonic generation and entries
   of the form `{type: sub|lkid|gid|jti, id, revoked_at}`. A matching `sub`, `lkid` or `gid`
   denies the token when `revoked_at >= iat`. A matching `jti` always denies. Keep an entry
   on the list for 15 minutes and 30 seconds after `revoked_at`. The issuer continues to
   deny affected issuance durably after list entries age out. A token dated after a
   matching lane, key or row entry passes that verifier rule. That rule gives no permission
   to mint another token through a revoked lane, lane key or grant row.
5. **Refresh revocation state.** Products fetch the signed list every 30 seconds and enforce
   a revocation within 60 seconds when they can reach the issuer. Verify the list signature,
   check its generation time and persist the highest accepted generation across restarts to
   reject lower generations. A fetch cannot renew the age of the list or replace a more
   recent accepted list with an older one. Deny on missing or invalid revocation state, missing
   or stale JWKS, unknown `kid` after refresh, or any failed token check. When refresh fails,
   the last valid list can be used through five minutes of age, measured from its signed
   generation time. Beyond five minutes, deny all tokens for that issuer. Show the age of
   the last valid list on product health.

Append every issuance, denial and revocation to a local append-only log. Before acknowledging
a revoke, make its local record durable with `fsync`. Before returning a token, append the
issuance record locally and fail closed if the append fails. Deliver local records to Ostrom's
ledger asynchronously with retry and alert on a delivery backlog. Record the time, operation,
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
  the current revision digest and revocation-set digest reconciled from Ostrom's ledger
  copy. If reconciliation or attestation fails, issuance stays disabled.

## Signing formats to pin before implementation

The design defines the fields an issuance request, a signed revoked list and a passkey
approval or recovery assertion must bind. The canonical issuance bytes, list encoding and
signature envelope, grant and revocation-set digest inputs, and passkey challenge encodings
still need to be pinned before implementations can exchange messages. Recovery also needs
to establish how the issuer detects a ledger copy that missed locally durable revocations
or activations before a whole-host loss, and how it resumes list publication above the
previous generation. Keep issuance disabled if current state cannot be established.

## Pinned agreement fixtures

The [shared JSON fixture](fixtures/issuer-lane-key-phase-1.json) contains fixed synthetic
public keys, a clock, compact JWTs, signed example list bytes and named expected outcomes
for TypeScript and Rust. List signatures cover the fixture's literal UTF-8 payload bytes.
The list envelope and field encodings in the fixture are examples for checking signatures
and verifier decisions while the wire format is open. Issuer vectors supply structured
inputs at the issuance, grant activation, recovery and audit boundaries. They use expected
signature and assertion verification results where the signable encoding is still open.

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
