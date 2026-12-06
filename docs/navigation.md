# Dashboard navigation

The desktop sidebar and phone tab bar start with Home (`#home`), Lanes (`#lanes`), and
Analytics (`#analytics`). The phone tab bar ends with More. The desktop sidebar's lower group
and phone More menu list System & Health (`#system`), Orchestration (`#orchestration`), Control
(`#control`), Decisions (`#decisions`), and Settings (`#settings`) in the same order.

## Phone, up to 720 px

Top-level screens have no Back arrow, including when reached from another place. Every detail
screen has a Back arrow labeled with its parent. It opens that parent from either a direct link
or an in-app visit. Browser Back still traverses the actual pages visited. It dismisses the Home
alert sheet before leaving Home.

| Detail | Parent |
| --- | --- |
| Decision and reminder details | Decisions |
| Lane detail, Workers & Runs, session links and lane topology | Lanes |
| Factory Throughput and Adoption listings | Analytics |
| Open-Source, Published Posts and Blog Views item details | Their Adoption listing |
| Appearance, Availability & Version and Session & Actions | Settings |
| Session Inspector opened from the lane sheet | Lane sessions sheet |

Returning to Lanes restores its scroll position and Lane and Tasks filters. View and filter
pickers sit beside the page title in the topbar or with their section. Keep Back and the product
mark in the shared shell. A small, named info icon beside the title or a note at the bottom of
the page can explain the view. Keep freshness with the data it describes. Show Clear only inside
the filter it affects, and only while that filter differs from its default.

The populated PWA gate runs the pinned shared UI-25 VD on every scheduled route at 390 and
1280 CSS px. The filter cases select and clear a non-default choice in Lanes, Decisions, lane
checkpoints, and Analytics Delivery, Cost, and Quality. Adoption has no time range. The wider
Playwright matrix also checks rendered control locations and menu ownership. The artifact
`ostrom-shared-ui-audit` contains the shared VD verdict and events alongside that matrix.

## Desktop, above 720 px

The heading area shows a breadcrumb with clickable ancestors and the current page at the end.
Lane, decision and Adoption item names appear as data loads. The Session Inspector shows
`Lane sessions › Session Inspector` when opened from a lane sheet. Click **Lane sessions** to
return to the sheet. Control tab switches and desktop Settings section switches replace the
current history entry.

## Mobile tab bar release check

When a physical iPhone is unavailable, run the release candidate on build-sg using WebKit's
iPhone profile at 390 CSS px in light and dark. Run the default browser-inset check, then set
`:root { --tabbar-inset: 34px !important; }` for the 34 CSS px replay. Record the candidate SHA,
profile, themes, browser and simulated inset, and the selector and CSS value used for simulation.
Use the shared UI-12 and UI-26 results from the PWA gate for the bar.

For the 34 CSS px replay, the bar ends at the viewport bottom. Computed bar padding and the
distance from the lowest control to the bar edge are 38 CSS px, allowing the shared UI-12
tolerance in either direction. The lowest rendered label or icon sits a further 4 CSS px above
the control edge. Verify the document, body, and shell add no second inset to the fixed bar
clearance. The route outlet may reserve scrolling space for its last row. Home, Lanes, and
Analytics each have an icon and a readable single-line label. An icon-only More is acceptable
when it is accessible and opens secondary navigation.

Record the installed check as **pending owner look**. The owner checks the installed app
during normal use after release, with the result tracked in Coase's 01:00 UTC digest. If the
owner still sees the gap, Ostrom prepares the 14 CSS px cap variant and Duhem verifies it
before promotion. The default release check uses the full OS inset.

## Existing links

`#overview`, `#report`, and `#digests` open Home. `#more` opens Settings.
`#lanes/orchestration` opens Orchestration, and `#blog-views` opens the Blog Views listing.
Analytics and Control tab links open the requested tab as part of their top-level place.
Analytics keeps **Compare prior period** in the phone range menu and **Compare prior** beside
the desktop range options.
