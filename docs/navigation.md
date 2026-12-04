# Dashboard navigation

1. **Top-level places.** The desktop sidebar and phone tab bar start with Home (`#home`),
   Lanes (`#lanes`), and Analytics (`#analytics`), in that order. The phone tab bar ends with More.
   The desktop sidebar’s lower group and phone More menu list the same places in this order.

   1. System & Health (`#system`)
   2. Orchestration (`#orchestration`)
   3. Control (`#control`)
   4. Decisions (`#decisions`)
   5. Settings (`#settings`)

2. **Page title menus switch views within the current place.** Analytics offers Delivery, Cost,
   Quality, and Adoption. System & Health offers Hosts, Alerts & Friction, Activity, and Digest.
   Use the sidebar or the phone tab bar and More menu to change places.
3. **Show one title on phones.** When a page has a view menu, its selected view supplies the
   visible title, such as `Delivery ▾`. The page heading remains available to screen readers,
   and the active navigation item identifies the place.
4. **Label header actions.** Use visible labels for page actions and give the back arrow an
   accessible label that names its destination. In Analytics, the range menu includes **Compare
   prior period** when the view supports it. The menu shows a checkmark when comparison is on.
   Desktop Analytics keeps the **Compare prior** button alongside the range options.

Existing hashes still resolve. `#more` opens Settings, `#lanes/orchestration` opens Orchestration,
and `#overview`, `#report`, and `#digests` open Home. `#blog-views` opens `#adoption/page`.
Deep links into lanes, decisions, Analytics, Control, and Settings still open their requested views.
