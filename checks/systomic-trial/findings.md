# Systomic UI trial

- Commit `88025476edcad3843a95d5c6fa0f2a26f658467f`
- Branch head `f61775c8a209231d45668687e0c74679caa82997`
- CI run https://github.com/onsager-ai/ostrom/actions/runs/47925255134
- Generated 2026-12-07T21:39:09.797Z on Linux X64
- Tools `systomic@0.4.0`, `stylelint@18.1.0`, `oxlint@1.96.0`

## Coverage and limitations

- The primary and legacy web dashboards (`src/platform/dashboard-v2.html`, `src/platform/dashboard.html`, `src/cli/dashboard.html`) use inline CSS and vanilla JavaScript, with no React, JSX, TSX, or Tailwind. The 13 `systomic/stylelint` rules scan inline `<style>` blocks with original HTML line numbers. Inline style attributes and JavaScript are outside the CSS scan.
- In `systomic@0.4.0`, `systomic/no-hardcoded-values` is an Oxlint JSX rule. It runs in the `apps/ios/src/**/*.{ts,tsx}` scan and is unavailable in the Stylelint scan of HTML `<style>` blocks.
- `@systomic-*` JSDoc component annotations apply to JSX and TSX components. The vanilla HTML and CSS dashboards have no annotation coverage.

## Summary

| Surface | Rule | Findings |
| --- | --- | ---: |
| Web dashboards | **Total** | 77 |
| Web dashboards | `systomic/animation-duration` | 1 |
| Web dashboards | `systomic/focus-visible` | 4 |
| Web dashboards | `systomic/hit-slop` | 2 |
| Web dashboards | `systomic/input-font-size` | 1 |
| Web dashboards | `systomic/interactive-cursor` | 40 |
| Web dashboards | `systomic/interactive-select-none` | 23 |
| Web dashboards | `systomic/letter-spacing` | 6 |
| iOS preview | **Total** | 25 |
| iOS preview | `systomic/no-conditional-overlay` | 1 |
| iOS preview | `systomic/no-hardcoded-values` | 19 |
| iOS preview | `systomic/prefer-temporal` | 5 |

## Web dashboards

### `src/cli/dashboard.html`

- `src/cli/dashboard.html:9:261` `systomic/letter-spacing` \`letter-spacing: -.6px\` sets letter spacing to -2.31%, below the allowed -2% to 0% range. (systomic/letter-spacing)
- `src/cli/dashboard.html:9:545` `systomic/letter-spacing` \`letter-spacing: .08em\` sets letter spacing to 8%, above the allowed -2% to 0% range. (systomic/letter-spacing)

### `src/platform/dashboard-v2.html`

- `src/platform/dashboard-v2.html:69:78` `systomic/letter-spacing` \`letter-spacing: -.025em\` sets letter spacing to -2.5%, below the allowed -2% to 0% range. (systomic/letter-spacing)
- `src/platform/dashboard-v2.html:74:1` `systomic/interactive-cursor` \`.skel-bar.skel-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:74:1` `systomic/interactive-select-none` \`.nav-btn, .circle-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:77:1` `systomic/interactive-cursor` \`a.data-row\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:77:1` `systomic/interactive-cursor` \`a.kpi-cell\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:77:1` `systomic/interactive-cursor` \`a.row\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:77:1` `systomic/interactive-select-none` \`.pulse-problems-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:85:1` `systomic/focus-visible` \`:focus\` styles mouse focus too. Use \`:focus-visible\`. (systomic/focus-visible)
- `src/platform/dashboard-v2.html:100:1` `systomic/interactive-select-none` \`.copy-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:104:1` `systomic/interactive-cursor` \`.copy-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:131:1` `systomic/interactive-cursor` \`.copy-btn)\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:146:49` `systomic/focus-visible` \`:focus\` styles mouse focus too. Use \`:focus-visible\`. (systomic/focus-visible)
- `src/platform/dashboard-v2.html:148:1` `systomic/interactive-cursor` \`.circle-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:148:1` `systomic/interactive-cursor` \`.icon-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:148:1` `systomic/interactive-select-none` \`.icon-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:156:1` `systomic/interactive-cursor` \`.close-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:156:1` `systomic/interactive-select-none` \`.close-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:158:1` `systomic/interactive-select-none` \`.filter-toggle\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:191:1` `systomic/interactive-cursor` \`.crumb-link\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:250:1` `systomic/interactive-cursor` \`.skel-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:250:1` `systomic/interactive-select-none` \`.skel-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:251:1` `systomic/interactive-cursor` \`.skel-btn-sm\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:251:1` `systomic/interactive-select-none` \`.skel-btn-sm\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:285:1` `systomic/interactive-cursor` \`.link-row\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:322:1` `systomic/interactive-cursor` \`a.pill\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:326:1` `systomic/interactive-cursor` \`.back-link\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:349:1` `systomic/interactive-select-none` \`.info-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:355:1` `systomic/interactive-cursor` \`.info-btn)\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:356:1` `systomic/interactive-cursor` \`.info-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:361:1` `systomic/interactive-select-none` \`.analytics-switch\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:371:1` `systomic/interactive-select-none` \`.analytics-toggle\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:382:1` `systomic/interactive-select-none` \`.btn-ghost, .btn-primary\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:388:1` `systomic/interactive-cursor` \`.btn-danger\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:388:1` `systomic/interactive-select-none` \`.btn-danger\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:426:13` `systomic/focus-visible` \`:focus\` styles mouse focus too. Use \`:focus-visible\`. (systomic/focus-visible)
- `src/platform/dashboard-v2.html:465:1` `systomic/interactive-cursor` \`.btn-ghost)\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:535:32` `systomic/focus-visible` \`:focus\` styles mouse focus too. Use \`:focus-visible\`. (systomic/focus-visible)
- `src/platform/dashboard-v2.html:560:1` `systomic/interactive-cursor` \`.fleet-text-link\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:580:1` `systomic/interactive-cursor` \`.legend-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:580:1` `systomic/interactive-select-none` \`.legend-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:694:1` `systomic/interactive-cursor` \`.btn-primary\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:738:90` `systomic/letter-spacing` \`letter-spacing: -.025em\` sets letter spacing to -2.5%, below the allowed -2% to 0% range. (systomic/letter-spacing)
- `src/platform/dashboard-v2.html:752:1` `systomic/interactive-cursor` \`.pulse-decisions-link\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:759:1` `systomic/interactive-cursor` \`.pulse-problems-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:791:73` `systomic/letter-spacing` \`letter-spacing: -.025em\` sets letter spacing to -2.5%, below the allowed -2% to 0% range. (systomic/letter-spacing)
- `src/platform/dashboard-v2.html:827:1` `systomic/interactive-select-none` \`.analytics-switch-sticky\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:832:1` `systomic/interactive-cursor` \`.analytics-switch\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:845:1` `systomic/interactive-cursor` \`.filter-toggle\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:856:1` `systomic/interactive-cursor` \`.analytics-toggle\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:878:1` `systomic/interactive-select-none` \`.system-switch\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:906:3` `systomic/interactive-cursor` \`.system-switch\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:923:3` `systomic/interactive-select-none` \`.analytics-range-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:930:3` `systomic/interactive-select-none` \`.analytics-info-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:978:1` `systomic/interactive-cursor` \`.link-more\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1029:1` `systomic/interactive-cursor` \`.cmd-close\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1029:1` `systomic/interactive-select-none` \`.cmd-close\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:1073:3` `systomic/interactive-cursor` \`.rail-toggle\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1073:3` `systomic/interactive-select-none` \`.rail-toggle\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:1081:3` `systomic/interactive-cursor` \`.nav-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1134:3` `systomic/interactive-cursor` \`.analytics-switch-sticky\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1159:64` `systomic/animation-duration` \`animation: drill-highlight 1.5s ease-out\` is 1500ms. UI animations stay at or under 300ms: shorter animations feel more responsive. (systomic/animation-duration)
- `src/platform/dashboard-v2.html:1162:1` `systomic/hit-slop` \`.analytics-picker-btn\` is 16×16px: too small to hit reliably. Extend its hit area to 44px with a pseudo-element, without changing how it looks: \`position: relative; .analytics-picker-btn::after { content: ""; position: absolute; inset: -14px; }\`. (systomic/hit-slop)
- `src/platform/dashboard-v2.html:1162:1` `systomic/interactive-select-none` \`.analytics-picker-btn\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard-v2.html:1183:3` `systomic/interactive-cursor` \`.analytics-info-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1195:3` `systomic/interactive-cursor` \`.analytics-picker-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1200:3` `systomic/interactive-cursor` \`.analytics-range-btn\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1226:1` `systomic/interactive-cursor` \`.btn-ghost\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard-v2.html:1228:1` `systomic/hit-slop` \`.owner-log-private input\` is 20×20px: too small to hit reliably. Extend its hit area to 44px with a pseudo-element, without changing how it looks: \`position: relative; .owner-log-private input::after { content: ""; position: absolute; inset: -12px; }\`. (systomic/hit-slop)

### `src/platform/dashboard.html`

- `src/platform/dashboard.html:40:41` `systomic/letter-spacing` \`letter-spacing: -.025em\` sets letter spacing to -2.5%, below the allowed -2% to 0% range. (systomic/letter-spacing)
- `src/platform/dashboard.html:55:3` `systomic/interactive-select-none` \`.button\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard.html:65:5` `systomic/input-font-size` \`font-size: 15px\` makes text fields 15px on phones. iOS Safari zooms in below 16px on focus; use 16px on phones. (systomic/input-font-size)
- `src/platform/dashboard.html:92:3` `systomic/interactive-select-none` \`.lane-toggle\` styles a clickable element but sets no \`user-select\`. A double click or a drag across it selects its label: add \`-webkit-user-select: none; user-select: none\` (Safari needs the prefix). (systomic/interactive-select-none)
- `src/platform/dashboard.html:118:3` `systomic/interactive-cursor` \`.row-link\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard.html:130:3` `systomic/interactive-cursor` \`.lane-toggle\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)
- `src/platform/dashboard.html:148:3` `systomic/interactive-cursor` \`.nav-link\` styles a clickable element but sets no cursor. Clickable elements show the pointer cursor in this product: add \`cursor: pointer\`. (systomic/interactive-cursor)

## iOS preview

### `apps/ios/src/App.tsx`

- `apps/ios/src/App.tsx:61:17` `systomic/prefer-temporal` \`new Date()\` to \`Temporal.Now.instant()\` for a timestamp, \`Temporal.Now.zonedDateTimeISO()\` for local date and time, \`Temporal.Now.plainDateISO()\` for today.
- `apps/ios/src/App.tsx:189:43` `systomic/no-hardcoded-values` \`fontSize: 15\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/App.tsx:193:6` `systomic/no-conditional-overlay` \`&lt;LaneSheet&gt;\` is rendered conditionally, so it can't animate out or return focus. Always render it and pass the condition to \`open\` (with \`onOpenChange\`).

### `apps/ios/src/components/OfflineBanner.tsx`

- `apps/ios/src/components/OfflineBanner.tsx:6:100` `systomic/no-hardcoded-values` \`borderRadius: 12\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/components/OfflineBanner.tsx:6:113` `systomic/no-hardcoded-values` \`padding: 10\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/components/OfflineBanner.tsx:7:51` `systomic/no-hardcoded-values` \`fontSize: 15\` hardcodes a length. Use a value from the scale or a token.

### `apps/ios/src/components/ui.tsx`

- `apps/ios/src/components/ui.tsx:41:30` `systomic/no-hardcoded-values` \`fontSize: 15\` hardcodes a length. Use a value from the scale or a token.

### `apps/ios/src/demo.ts`

- `apps/ios/src/demo.ts:4:31` `systomic/prefer-temporal` \`Date\` mixes a moment in time with a local calendar date. Pick \`Temporal.Instant\` (a moment), \`Temporal.ZonedDateTime\` (a moment in a zone), \`Temporal.PlainDate\` (a calendar date) or \`Temporal.PlainDateTime\`.
- `apps/ios/src/demo.ts:5:47` `systomic/prefer-temporal` \`new Date(ms)\` to \`Temporal.Instant.fromEpochMilliseconds(ms)\`.
- `apps/ios/src/demo.ts:6:18` `systomic/prefer-temporal` \`new Date(ms)\` to \`Temporal.Instant.fromEpochMilliseconds(ms)\`.
- `apps/ios/src/demo.ts:48:16` `systomic/prefer-temporal` \`new Date(ms)\` to \`Temporal.Instant.fromEpochMilliseconds(ms)\`.

### `apps/ios/src/screens/AnalyticsScreen.tsx`

- `apps/ios/src/screens/AnalyticsScreen.tsx:28:40` `systomic/no-hardcoded-values` \`fontSize: 32\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/AnalyticsScreen.tsx:29:79` `systomic/no-hardcoded-values` \`borderTopWidth: 1\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/AnalyticsScreen.tsx:35:73` `systomic/no-hardcoded-values` \`gap: 6\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/AnalyticsScreen.tsx:36:121` `systomic/no-hardcoded-values` \`gap: 4\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/AnalyticsScreen.tsx:38:74` `systomic/no-hardcoded-values` \`borderTopLeftRadius: 5\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/AnalyticsScreen.tsx:38:99` `systomic/no-hardcoded-values` \`borderTopRightRadius: 5\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/AnalyticsScreen.tsx:39:58` `systomic/no-hardcoded-values` \`fontSize: 15\` hardcodes a length. Use a value from the scale or a token.

### `apps/ios/src/screens/HomeScreen.tsx`

- `apps/ios/src/screens/HomeScreen.tsx:20:53` `systomic/no-hardcoded-values` \`fontSize: 15\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/HomeScreen.tsx:22:91` `systomic/no-hardcoded-values` \`minHeight: 44\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/HomeScreen.tsx:24:57` `systomic/no-hardcoded-values` \`fontSize: 15\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/HomeScreen.tsx:26:29` `systomic/no-hardcoded-values` \`gap: 4\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/HomeScreen.tsx:27:105` `systomic/no-hardcoded-values` \`gap: 2\` hardcodes a length. Use a value from the scale or a token.

### `apps/ios/src/screens/LanesScreen.tsx`

- `apps/ios/src/screens/LanesScreen.tsx:26:52` `systomic/no-hardcoded-values` \`borderBottomWidth: 1\` hardcodes a length. Use a value from the scale or a token.
- `apps/ios/src/screens/LanesScreen.tsx:47:84` `systomic/no-hardcoded-values` \`fontSize: 23\` hardcodes a length. Use a value from the scale or a token.
