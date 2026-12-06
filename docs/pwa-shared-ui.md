# Shared UI verification in the PWA gate

Ostrom's reviewable gate stages the shared pack at `.shared-ui-rules/` from
the exact Onsager revision in CI. [The released-runtime manifest](../duhem-pwa.yml)
registers the unchanged UI-25 definition with the route and filter inputs from
[`shared-ui-routes.mjs`](../scripts/pwa-gate/shared-ui-routes.mjs). The gate
exports the child run's events and retains the aggregate manifest verdict.
The seeded API smoke check has its own definition and evidence.

[The browser-primitive manifest](../duhem-pwa-candidate.yml) adds complete shared
definitions for UI-12, UI-25 title geometry and UI-26. To compare it on the same
populated preview, run the usual PWA gate prerequisites using the released tool
on `PATH` and set these additional inputs before running the gate:

```sh
PWA_SHARED_UI_CANDIDATE_DUHEM=/path/to/candidate/duhem \
PWA_SHARED_UI_CANDIDATE_SIDECAR_DIR=/path/to/candidate/sidecar \
bash scripts/pwa-gate/run.sh
```

Build the browser-primitive binary and sidecar from the same Duhem Git revision.
The development comparison pins both to
`db3a114dbc7f229eaa43693328ed939010cdf056`. The released gate still uses
v0.9.7. The additional manifest records its own reports and exported leaf
events under `pwa-evidence/shared-ui-candidate/`. The comparison uses
structured observations. Screenshot capture stays with the existing PWA gate.

The candidate observes titles at the 30 scheduled URLs across all five
Chromium widths and both themes. It also checks the bound Home tab's safe-area
clearance, all three bound primary tab labels and the Decisions destination
under More at 390 px. The WebKit iPhone 13 replay uses Home in both themes.
The declared native inset is 0 CSS px for this emulation. The simulated inset is
34 CSS px, with 38 CSS px expected at the control edge and 42 CSS px at the
sampled label, each within 2 CSS px. Installed iPhone evidence is pending owner
look.

## Rule coverage

Rule IDs refer to the [shared UI guidelines](https://github.com/onsager-ai/onsager/blob/fbcf8eb33f97d030a3b292f68f3a526995600131/docs/ui-aesthetics-guidelines.md).
The existing product journeys and audit remain in force. Their coverage is
limited to exercised routes, states and assertions.

| Rule | Evidence in this change |
| --- | --- |
| UI-01 | Existing navigation journeys exercise root and drill-in Back, direct entry and desktop breadcrumbs. |
| UI-02 | Existing mobile control journeys and shared UI-25 checks exercise selected inline and folded controls. |
| UI-03 | Public content and vocabulary require review where applicable. |
| UI-04 | Existing Home and Decisions journeys exercise seeded items and the owner decision flow. Review classification on real data. |
| UI-05 | Existing Home and source-freshness journeys exercise selected status disclosures. Review thresholds and same-screen status consistency. |
| UI-06 | Retain keyboard and tap focus review. |
| UI-07 | Existing filter-persistence journeys exercise selected filters. UI-25 covers Clear placement and lifecycle for six filters. |
| UI-08 | Existing Home drill-in journeys exercise selected destinations, focus, target visibility and return. |
| UI-09 | Existing journeys exercise selected empty and error states. Review all applicable loading and recovery states. |
| UI-10 | Review space reserved during loading and interaction. |
| UI-11 | Existing overflow checks and candidate title geometry cover sampled surfaces. Review primary text and figures elsewhere. |
| UI-12 | Existing minimum and maximum clearance checks cover the complete rendered bar. Candidate VDs measure bound control and label clearance using Duhem's native and synthetic observations. |
| UI-13 | Existing PWA audits exercise text, graphics and controls in both themes. Review other states and surfaces. |
| UI-14 | Review responsive tap feedback and timing. |
| UI-15 | Existing navigation and drill-in journeys exercise scroll restoration on selected journeys. |
| UI-16 | Existing audit measures scoped touch target geometry. Review effective hits and adjacent spacing. |
| UI-17 | Review whether status labels describe outcomes using real examples. |
| UI-18 | Review whether long goals, titles and action summaries remain readable. Existing overflow findings inform this review. |
| UI-19 | Review owner-facing text for internal identifiers and jargon. |
| UI-20 | Review metric targets, comparisons, due dates and freshness together. Existing freshness journeys cover selected presentations. |
| UI-21 | Review product routes for dedicated views rather than raw contributor docs. |
| UI-22 | Review stacked reflow of applicable tables at narrow widths. Existing overflow evidence does not establish the required reflow. |
| UI-23 | Compare displayed catalog counts with the entries those pages show. |
| UI-24 | Review consistent metric units and named ratio denominators. |
| UI-25 | Existing shell, slot, alignment and selector-menu checks remain. The released manifest runs row and filter checks. The candidate adds rendered title geometry. |
| UI-26 | Existing checks cover headings, navigation, menu icons, label and icon placement, and More. The candidate covers bound mobile labels, marker family and More behavior. |
| UI-25/26 route completeness | Existing audit compares scheduled and reached routes with the router inventory by width and theme. The associated test adds a page only to the router and requires a coverage failure. |

## Baseline comparison

On dashboard source `66f754f7aac8e6f220b742adf1753f0f1ede00b8`, all
300 Chromium route/theme/width cases were reached and the router coverage
check reported no omissions. The old shared checks still reported UI defects
in all 300 cases, including the missing marked page title and mobile labels.
Both WebKit themes reached Home and reported failures. The released manifest
returned two failed checks at this same dashboard source and exported its
child run successfully. The independent added-router-page control rejects
`#synthetic` when the route has no scheduled journey.

The shared fixture suite has passing positive fixture controls. Product
adoption also needs a passing comparison on the applicable approved Ostrom
revision. Keep this gate in draft while that product evidence is pending.
