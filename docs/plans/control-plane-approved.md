# Control Plane approved scope

This document records the approved active Control Plane scope under decisions 3446–3448. It records existing decisions; it does not add product direction or release approval. [`docs/direction.md`](../direction.md) is standing product context, not the current approved work plan.

## Acceptance cases

### Cost display fixes — decision 3446

Tracked in [PR #1124](https://github.com/onsager-ai/ostrom/pull/1124).

- Show a visible chart title.
- Do not render a one-point sparkline.
- Make the hourly legend clear.
- Provide paired phone captures and shared icon-name QA.

### Analytics card cleanup — decision 3447

This cleanup follows PR #1124.

- Use a sentence-case label, a value, and at most one short comparison.
- Show one page-level data time.
- Put input details behind details disclosure.
- Combine weekly goals.
- Use meaningful copy when an hour of data is missing.
- Provide paired light and dark captures at 390px.
- Apply the routine Duhem and Follett gate; decision 3448 adds recurring QA to the existing release gate.

## On hold or separate

- Home PR [#1115](https://github.com/onsager-ai/ostrom/pull/1115) remains a draft and is held for owner sign-off.
- Production rollout remains separately gated on a compatible AWB hook and writers.
- Selected-window draft [#1100](https://github.com/onsager-ai/ostrom/pull/1100) remains separate. This plan grants no merge or promotion approval for it.
