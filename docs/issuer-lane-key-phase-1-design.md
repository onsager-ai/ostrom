# Phase 1 issuer and lane keys

**Status** — Proposed for architecture review before implementation. Based on the reviewed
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
  the shadow key registry supplies no grant authority. Rows have explicit expiry, and renewal
  requires a new approved revision.
- **Rollback protection.** Bind revision order to the signed digest. Persist the highest
  activated revision and its digest alongside the active grants and revocations. Accept an exact
  repeat idempotently and reject older revisions or a different digest at the same revision.
  Activation and owner revocation must be durable across restart. If restored state cannot be
  reconciled with the last trusted revision and revocations, keep issuance disabled. Restore
  earlier grant content through a new owner-approved revision.
- **Principal.** Within an issuer, use Ostrom's immutable roster lane slug and an optional
  Worker class from the approved row. Across issuers, the identity is the pair of the unique
  configured `iss` and a collision-free `sub` encoding of the lane and optional class. Display
  names, host placement and T3 thread ownership can change independently. Bind each approved
  lane public key to its exact principal so a class cannot claim the parent lane's grant.
- **Custody.** The design proposes a dedicated, agent-free issuer host on a restricted tailnet
  path. The owner alone controls administration, console and backups, and installs a reviewed
  issuer release by digest. The issuer's Ed25519 private key is generated there, root-owned
  with mode `0400`, supplied to the service through systemd `LoadCredential`, and kept on the
  host. Products receive public keys through JWKS on the configured issuer's authenticated
  transport. Agent hosts and the Ostrom lane hold no issuer signing material.

## Issuance and verification

1. **Sign the issuance request.** The Ed25519 lane signature binds a versioned issuance
   operation to its issuer, lane, optional class, requested product audience and actions,
   timestamp, nonce and lane key identifier. Verify against the key authorized for that
   principal. Ostrom's shadow signatures already bind an operation to its request bytes,
   timestamp and nonce. Issuance needs a documented signing format shared by both libraries.
   Bound timestamp acceptance and atomically consume each key and nonce pair across concurrent
   requests. Retain that replay state through the request acceptance window, including
   restarts. After a lost reply, a client can send a freshly signed request with a fresh nonce.
2. **Apply the grant.** Resolve the row from the active approved revision for the exact
   principal and audience. Reject missing, revoked or expired authority and any request whose
   actions exceed the row. Rate-limit per lane across its classes. Return an audience-bound
   EdDSA JWT for the requested action subset with `iss`, `sub`, `aud`, `act`, `iat`, `exp`,
   `jti` and `rev` (the grants revision), plus the issuer signing key's `kid` in the protected
   header. Token lifetime is at most 15 minutes. The lane key authenticates issuance. Product
   access uses bearer tokens with proof of possession deferred beyond Phase 1.
3. **Use one library contract.** TypeScript first, then Rust for Semon. `getToken(aud, actions)`
   reads the lane private key from the encrypted store or a mode-`0600` file. Environment
   variables never carry the key. Cache by principal, audience and requested actions, and replace
   the token starting 60 seconds before expiry. `verify(token, aud, action)` uses the product's
   configured issuer and expected audience and action. Pin EdDSA with Ed25519, resolve the
   protected `kid` from trusted JWKS cached for at most five minutes, and check the signature,
   issuer, audience, action, required claims and expiration with 30 seconds of clock skew.
   Both libraries agree on validation and denial behavior.
4. **Enforce revocation.** The issuer verifies an owner passkey revocation against its target,
   durably records it, and immediately denies affected issuance. Publish a signed revoked list
   of lanes, lane keys and token IDs with its generation time. Revoking a row invalidates
   every token issued from that row, including tokens still within their JWT expiry. The
   verifier checks the list's signature, generation time and applicable revocations. A fetch
   cannot renew the age of an older list or replace a more recent accepted list. Deny on
   missing, invalid or stale revocation state,
   missing or stale JWKS, unknown `kid` after refresh, or any failed token check. A product with
   a still-fresh pre-revoke list can accept a previously issued token for up to five minutes
   after revoke, or until its token validity ends if sooner. The separate 60-second
   propagation target requires products to obtain the newer list within that time.

Append every issue, denial and revocation to a local append-only log and to Ostrom's ledger.
Record the time, operation, outcome, bounded reason and relevant verified principal, audience,
revision and key or token identifiers. Keep bearer values, private keys, passkey assertions,
signed requests and raw authorization headers out of logs, traces and errors.

## Bootstrap, rotation and recovery

- **Bootstrap and routine rotation.** The owner establishes the passkey trust pin and first
  approved grant revision. Products start with a trusted issuer identity and authenticated
  key distribution path, and deny until both JWKS and the signed revoked list validate.
  For routine signing-key rotation, publish the new public key before first use and retain the
  old public key through the last token expiry plus permitted skew. Enroll replacement lane
  keys through an approved revision and retire the old keys. Replacing the owner passkey pin
  is an owner-controlled trust change.
- **Lane key loss or compromise.** Revoke the old key and invalidate tokens minted under it.
  Enroll a replacement through owner approval. Until revocation takes effect, possession of
  a lane key allows issuance within that key's active grant and rate limit.
- **Bearer leak.** Revoke the exposed `jti` when known or revoke the affected grant when the
  exposure cannot be narrowed. A copied bearer can be used for its signed audience and
  actions until expiration or until the verifier sees the revocation or fails closed.
- **Issuer key loss or compromise.** Treat key loss as an issuer outage. A compromised signer
  can forge any lane's tokens and, if shared, forge revocation metadata. Stop trusting the
  affected signing key through owner-controlled trust recovery. Bootstrap a fresh signer
  and current revocation state before reopening issuance. Routine rotation overlap applies
  only to trusted keys.
- **Outage and rollback.** An unavailable issuer cannot mint tokens. Cached tokens can be
  accepted only while their token validity, JWKS freshness and revocation freshness all
  hold. Restore reviewed software by digest only if it enforces the current trust rules and
  preserves the active revision floor and revocations. An older digest or backup cannot
  reinstate revoked access.

## Review questions

- Does the 60-second product revocation target apply during refresh failure, given the
  five-minute fail-closed limit? Confirm the guarantee and how clients meet it before fixing
  the refresh contract.
- How does the signed list let a product apply a row or lane-key revoke to every affected
  token? The token's `kid` identifies the issuer signing key. Confirm whether the list carries
  the affected `jti` values and how long it retains them, or whether another binding is needed.
- Is row expiry checked at issuance only, or must JWT validity including clock skew end by
  row expiry? Pin that boundary and the issuance request timestamp window separately from
  the 30-second JWT tolerance.
- Where does the trusted revision and revocation floor live across whole-host restore, and
  how does the owner replace a broken trust pin? Pin the recovery procedure and the signed
  encodings before either library adopts the wire contract.
- If the local audit append or delivery to the ledger fails, what must complete before the
  issuer acknowledges issuance or revocation?

## Pinned agreement fixtures

The source specifies these nine denial classes. Pin the same product-side inputs and outcomes
for TypeScript and Rust, and pin the issuer-side inputs at the issuance boundary.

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
