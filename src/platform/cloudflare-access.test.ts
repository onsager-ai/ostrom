import assert from "node:assert/strict";
import { test } from "node:test";

import { cloudflareAccessVerifier } from "./cloudflare-access.ts";
import { fixtureAccess } from "./m4-adapter.fixture.ts";

test("Cloudflare Access rejects a signed assertion without exp", async () => {
  const { options, assertion } = fixtureAccess();
  const verify = cloudflareAccessVerifier(options);
  const email = "fixture-owner@example.test";
  assert.deepEqual(await verify([assertion(email)]), { email });
  assert.equal(await verify([assertion(email, { exp: undefined })]), false);
});
