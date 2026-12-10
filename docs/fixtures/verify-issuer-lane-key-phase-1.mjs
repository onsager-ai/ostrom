// Checks the checked-in synthetic signatures. Product and issuer policy are fixture expectations.
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const fixture = JSON.parse(
  readFileSync(new URL('./issuer-lane-key-phase-1.json', import.meta.url), 'utf8'),
);

// Include cases with valid signatures that are denied later by policy.
const signed = {
  tokens: [
    'valid', 'expired', 'wrongIssuer', 'unknownKey', 'missingLaneKey', 'missingGrant',
    'atRevocation', 'afterRevocation',
  ],
  lists: [
    'fresh', 'fiveMinutesOld', 'stale', 'lowerGeneration', 'olderGenerationTime', 'laneRevoked',
    'laneKeyRevoked', 'grantRevoked', 'tokenRevoked', 'secondSigner',
  ],
  requests: ['valid', 'wrongAction', 'minus60', 'plus60', 'minus61', 'plus61'],
};
const rejected = {
  tokens: { invalidSignature: 'EdDSA', unsigned: 'none', hs256: 'HS256' },
  lists: { invalidSignature: 'EdDSA' },
  requests: {},
};

function decodeSegment(segment, label) {
  assert.match(segment, /^[A-Za-z0-9_-]+$/, label);
  const bytes = Buffer.from(segment, 'base64url');
  assert.equal(bytes.toString('base64url'), segment, label);
  return bytes;
}

function checkVector(compact, label, expectedAlgorithm, expectedValid) {
  const segments = compact.split('.');
  assert.equal(segments.length, 3, label);
  const [header, payload, signature] = segments;
  const { alg, kid } = JSON.parse(decodeSegment(header, label).toString('utf8'));
  assert.equal(alg, expectedAlgorithm, label);
  decodeSegment(payload, label);
  if (alg === 'none') {
    assert.equal(signature, '', label);
    return;
  }
  const signatureBytes = decodeSegment(signature, label);
  if (alg === 'HS256') {
    assert.equal(signatureBytes.length, 32, label);
    return;
  }
  assert.equal(signatureBytes.length, 64, label);
  assert.ok(Object.hasOwn(fixture.publicKeys, kid), `${label}: unknown fixture key`);
  const jwk = fixture.publicKeys[kid];
  assert.equal(jwk.kid, kid, label);
  assert.equal(jwk.kty, 'OKP', label);
  assert.equal(jwk.crv, 'Ed25519', label);
  const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  const signingInput = Buffer.from(`${header}.${payload}`, 'ascii');
  assert.equal(verify(null, signingInput, publicKey, signatureBytes), expectedValid, label);
}

for (const [group, validNames] of Object.entries(signed)) {
  const vectors = fixture[group];
  assert.deepEqual(
    Object.keys(vectors).sort(),
    [...validNames, ...Object.keys(rejected[group])].sort(),
    `${group}: classify every compact vector`,
  );
  for (const name of validNames) {
    checkVector(vectors[name], `${group}.${name}`, 'EdDSA', true);
  }
  for (const [name, algorithm] of Object.entries(rejected[group])) {
    checkVector(vectors[name], `${group}.${name}`, algorithm, false);
  }
  console.log(`${group}: verified ${validNames.length} Ed25519 signatures`);
}
