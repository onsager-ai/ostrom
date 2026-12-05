import assert from "node:assert/strict";
import { test } from "node:test";

import { cloudflareAccessVerifier } from "./cloudflare-access.ts";
import { fixtureAccess } from "./m4-adapter.fixture.ts";

test("Cloudflare Access rejects a signed assertion without exp", async () => {
  const { options, assertion } = fixtureAccess();
  const verify = cloudflareAccessVerifier(options);
  const email = "fixture-owner@example.test";
  const exp = Date.now() / 1000 + 60;
  assert.deepEqual(await verify([assertion(email, { exp, jti: "fixture-jti" })]), { email, exp, jti: "fixture-jti" });
  assert.equal(await verify([assertion(email, { exp: undefined })]), false);
});
