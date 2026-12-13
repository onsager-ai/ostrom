  function decisionsView(target, { itemId, itemKind, entry } = {}) {
    const list = el("div", "", "inbox-list");
    const pane = el("section", "", "inbox-pane");
    const inbox = group("div", "inbox", list, pane);
    const reading = itemId !== undefined;
    const folders = [["pending", "Pending"], ["recent", "Recent"], ["all", "All"]];
    const savedTab = selection(entry, "status");
    let tab = itemKind === "reminder" || savedTab === "reminders" ? "reminders"
      : savedTab === "resolved" ? "recent" : savedTab === "deferred" ? "all"
        : folders.some(([value]) => value === savedTab) ? savedTab : "pending";
    let laneFilter = selection(entry, "lane");
    let selected = itemId;
    let historyPage = entry?.historyPage ?? 0;
    let decisions;
    let reminders;
    let lanes = [];
    let decisionDeliveryTarget;
    const folderControls = segments(folders, tab, (value) => {
      if (reading || tab === "reminders") {
        openRoute(`#decisions?status=${value}`);
        return;
      }
      updateFilters(entry, { status: value });
      tab = value;
      selected = undefined;
      renderInbox();
    }, "Decision folders");
    function selectFolder() {
      folders.forEach(([value], index) => folderControls.children[index].setAttribute("aria-pressed", String(value === tab)));
    }
    const header = group("div", "inbox-head", folderControls);
    const mobileHeader = el("div", "", "phone-only");
    placeTopbarControl(header, mobileHeader);
    if (!reading && entry) {
      const laneReset = group("div", "lineup inbox-lane-filter");
      attachFilterClear(entry, { keys: ["lane"], desktop: laneReset, label: "Decision lane", reset: () => {
        laneFilter = "";
        updateFilters(entry, { lane: null });
        selected = undefined;
        renderInbox();
      } });
      target.append(mobileHeader, laneReset, inbox);
    } else target.append(mobileHeader, inbox);
    inbox.classList.toggle("reading", reading);

    function turnHistoryPage(offset) {
      historyPage += offset;
      selected = undefined;
      renderInbox();
      const [current, other] = offset > 0 ? [older, newer] : [newer, older];
      (current.disabled ? other : current).focus();
    }
    const newer = button("Newer", () => turnHistoryPage(-1), "btn-ghost");
    const older = button("Older", () => turnHistoryPage(1), "btn-ghost");
    const showing = el("span");
    showing.setAttribute("aria-live", "polite");
    const pager = group("div", "inbox-pages", showing, group("div", "lineup", newer, older));

    function renderInbox(focusPane = false) {
      const reminderTab = tab === "reminders";
      const source = reminderTab ? reminders : decisions;
      const laneId = lanes.find(({ slug, id }) => slug === laneFilter || id === laneFilter)?.id;
      const scoped = source?.filter(({ laneId: id }) => !laneFilter || id === laneId);
      const decided = reminderTab ? [] : scoped?.filter(isDecided).sort(historyNewestFirst);
      const pending = reminderTab ? [] : scoped?.filter(({ status, authority }) => status === "pending" && authority !== "chief_pm");
      const waiting = tab === "pending" && pending?.length === 0;
      const entries = reminderTab ? scoped : tab === "pending" ? pending : tab === "recent" ? decided
        : scoped && [...scoped.filter((record) => !isDecided(record)), ...decided];
      if (tab === "recent" && entries?.length) {
        if (reading || focusPane) {
          const index = entries.findIndex(({ id }) => id === selected);
          if (index >= 0) historyPage = Math.floor(index / historyPageSize);
        }
        historyPage = Math.min(historyPage, Math.ceil(entries.length / historyPageSize) - 1);
        if (entry) entry.historyPage = historyPage;
      }
      const start = tab === "recent" ? historyPage * historyPageSize : 0;
      const page = waiting ? decided.slice(0, historyPageSize)
        : tab === "recent" ? entries?.slice(start, start + historyPageSize) : entries;
      const active = reading ? source?.find(({ id }) => id === itemId)
        : page?.find(({ id }) => id === selected) ?? (waiting ? undefined : page?.[0]);
      selected = active?.id;
      list.replaceChildren();
      if (waiting) {
        const check = el("span", "✓");
        check.setAttribute("aria-hidden", "true");
        const empty = group("div", "inbox-waiting", check, el("span", "Nothing waiting for you"));
        empty.setAttribute("role", "status");
        list.append(drillTarget(empty, "decisions"));
        if (page.length) list.append(el("h2", "Recently decided", "inbox-recent-heading"));
      } else if (!entries?.length) {
        list.append(drillTarget(note(entries ? reminderTab ? "No reminders." : "No decisions." : "Loading…"), "decisions"));
      }
      for (const record of page ?? []) {
        const item = link("", decisionHref(reminderTab ? "reminder" : "decision", record.id), "inbox-item");
        if (!reading) drillTarget(item, `decision:${record.id}`);
        item.setAttribute("aria-current", String(record.id === selected));
        const outcome = !reminderTab && isDecided(record);
        const entryLane = lanes.find(({ id }) => id === record.laneId)?.name;
        const actor = record.decidedBy === "owner" ? "Owner" : record.decidedBy === "chief_pm" ? "Chief of Staff" : record.decidedBy;
        item.classList.toggle("inbox-outcome", outcome);
        item.append(el("strong", record.title ?? record.summary, "t1"), group("span", "meta",
          ...(!reminderTab && tab !== "pending" || outcome ? [pill(pulseAlertName(record.status))] : []),
          ...(outcome ? [...(actor ? [el("span", actor)] : []), age(decisionUpdatedAt(record))]
            : [age(record.createdAt, "opened "), ...(record.status === "deferred" && record.decidedAt ? [age(record.decidedAt, "deferred ")] : []),
              ...(entryLane ? [el("span", entryLane)] : [])])));
        if (!reading && !list.children.length) drillTarget(item.children[0], "decisions");
        list.append(item);
      }
      if (tab === "recent" && entries?.length > historyPageSize) {
        showing.textContent = `Showing ${start + 1}–${start + page.length} of ${entries.length}`;
        newer.disabled = start === 0;
        older.disabled = start + page.length === entries.length;
        list.append(pager);
      }
      pane.replaceChildren();
      if (!active) {
        if (reading) pane.append(note(source ? "This decision or reminder could not be found." : "Loading…"));
        return;
      }
      if (reading) setTitle(reminderTab ? active.summary : active.title);
      const laneName = lanes.find(({ id }) => id === active.laneId)?.name ?? active.laneId;
      if (reminderTab) {
        pane.append(drillTarget(el("h2", active.summary), `decision:${active.id}`),
          metadata([["Created", timeElement(active.createdAt)],
          ["Lane", detailValue(laneName)], ["Details", detailValue(active.detail)]]));
      } else {
        // Actions sit under the recommendation they act on; the record details follow.
        const [header, recommendation, details] = decisionContent(active, laneName);
        const controls = decisionControls(active, (record) => {
          decisions = decisions.map((item) => item.id === record.id ? record : item);
          updateBadge(decisions);
          tab = record.status === "deferred" ? "all" : "recent";
          if (!reading && entry) updateFilters(entry, { status: tab });
          selectFolder();
          selected = record.id;
          renderInbox(true);
        }, decisionDeliveryTarget);
        pane.append(drillTarget(header, `decision:${active.id}`), recommendation, ...(controls ? [controls] : []), details);
      }
      if (focusPane) {
        const title = pane.querySelector("h2");
        title.tabIndex = -1;
        title.focus();
      }
    }
    renderInbox();
    list.dataset.skeleton = "inbox";
    load(list, () => Promise.all([read("/v1/lanes"), tab === "reminders" ? read("/v1/reminders") : [],
      read("/v1/decisions?status=all"),
      read(viewerPath("/v1/health/summary")).catch((error) => { if (error.sessionEnded) throw error; })]), (data) => {
      if (decisionConfirmationOpen(pane)) return;
      const health = data[3];
      [lanes, reminders, decisions] = data;
      decisionDeliveryTarget = health?.displayConfig?.decisionDeliveryTarget;
      if (itemKind === "decision") {
        const active = decisions.find(({ id }) => id === itemId);
        if (active) tab = isDecided(active) ? "recent" : active.status === "pending" && active.authority !== "chief_pm" ? "pending" : "all";
        selectFolder();
      }
      renderInbox();
    });
  }
