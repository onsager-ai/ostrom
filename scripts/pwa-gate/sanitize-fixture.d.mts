export interface SanitizedFixture {
  fixtureVersion: "recorded-live-v1";
  capturedAt: string;
  timeZone: "Asia/Shanghai";
  responses: Record<string, unknown>;
}

export function validateSanitizedFixture(fixture: unknown): SanitizedFixture;
export function sanitizeFixture(recording: unknown): SanitizedFixture;
export function recordedResponse(fixture: SanitizedFixture, requestPath: string): unknown;
