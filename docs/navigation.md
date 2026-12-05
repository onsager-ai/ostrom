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
pickers sit in the top bar or in their section's heading row. Actions sit alongside their
heading or inside the relevant form. When a view picker supplies the visible title, the page
heading remains available to screen readers.

## Desktop, above 720 px

The heading area shows a breadcrumb with clickable ancestors and the current page at the end.
Lane, decision and Adoption item names appear as data loads. The Session Inspector shows
`Lane sessions › Session Inspector` when opened from a lane sheet. Click **Lane sessions** to
return to the sheet. Control tab switches and desktop Settings section switches replace the
current history entry.

## Existing links

`#overview`, `#report`, and `#digests` open Home. `#more` opens Settings.
`#lanes/orchestration` opens Orchestration, and `#blog-views` opens the Blog Views listing.
Analytics and Control tab links open the requested tab as part of their top-level place.
Analytics keeps **Compare prior period** in the phone range menu and **Compare prior** beside
the desktop range options.
