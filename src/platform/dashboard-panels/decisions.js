  const decisionFolders = [["pending", "Pending"], ["recent", "Recent"], ["all", "All"], ["owner-history", "Owner history"]];

  function ownerHistoryView(target, { itemId, entry }) {
    const reading = itemId !== undefined;
    let page = entry.historyOwnerPage ?? 0;
    const folders = segments(decisionFolders, "owner-history", (status) => {
      const params = new URLSearchParams({ status });
      const laneFilter = selection(entry, "lane");
      if (laneFilter) params.set("lane", laneFilter);
      openRoute(withParams("#decisions", params));
    }, "Decision folders");
    const header = group("div", "inbox-head", folders);
    const list = el("div", "", "inbox-list");
    list.dataset.skeleton = "inbox";
    const pane = el("section", "", "inbox-pane");
    const inbox = group("div", reading ? "inbox reading" : "inbox", list, pane);
    const label = (text, field) => group("label", "", el("span", text), field);
    function options(select, values, current) {
      select.replaceChildren(...values.map(([value, name]) => {
        const option = el("option", name);
        option.value = value;
        return option;
      }));
      select.value = current;
    }
    const search = el("input");
    search.type = "search";
    search.maxLength = 200;
    search.value = (selection(entry, "q") ?? "").slice(0, 200);
    const answeredBy = el("select");
    const outcome = el("select");
    const category = el("select");
    const lane = el("select");
    const answerChoices = [["owner", "Owner"], ["delegated", "Delegated"], ["unknown", "Unknown"], ["all", "Any or unanswered"]];
    const outcomes = ["pending", "approved", "rejected", "deferred", "resolved", "superseded", "retracted", "expired"];
    const categories = ["direction", "policy_exception", "weekly_plan", "release", "spending", "credentials", "infra_network", "owner_action", "routine"];
    options(answeredBy, answerChoices, selection(entry, "answeredBy", answerChoices.map(([value]) => value)) ?? "owner");
    options(outcome, [["all", "Any status"], ...outcomes.map((value) => [value, pulseAlertName(value)])],
      selection(entry, "outcome", ["all", ...outcomes]) ?? "all");
    options(category, [["", "All categories"], ...categories.map((value) => [value, pulseAlertName(value)])],
      selection(entry, "category", ["", ...categories]) ?? "");

    const submit = el("button", "Search", "btn-ghost");
    submit.type = "submit";
    const form = group("form", "inbox-history-filters", label("Title or decision ID", search), label("Answered by", answeredBy),
      label("Status", outcome), label("Category", category), label("Lane", lane), submit);
    form.setAttribute("aria-label", "Owner history filters");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      updateFilters(entry, { q: search.value.trim(), answeredBy: answeredBy.value, outcome: outcome.value,
        category: category.value, lane: lane.value });
      setPage(0);
    });
    let pageTrigger;
    const newer = button("Newer", () => setPage(page - 1, newer), "btn-ghost");
    const older = button("Older", () => setPage(page + 1, older), "btn-ghost");
    const showing = el("span");
    showing.setAttribute("role", "status");
    const pager = group("div", "inbox-pages", showing, group("div", "lineup", newer, older));
    function setPage(value, trigger) {
      entry.historyOwnerPage = page = value;
      pageTrigger = trigger;
      void reload();
    }
    target.append(header, ...(reading ? [] : [form]), inbox);
    const reload = load(reading ? pane : list, async () => {
      const lanes = await read("/v1/lanes");
      const selectedLane = selection(entry, "lane") ?? "";
      const laneId = lanes.find(({ id, slug }) => selectedLane === id || selectedLane === slug)?.id;
      if (reading) {
        const record = await read(`/v1/decisions/${encodeURIComponent(itemId)}?view=history`);
        return { lanes, record };
      }
      const params = new URLSearchParams({ view: "history", limit: String(historyPageSize + 1), offset: String(page * historyPageSize),
        status: selection(entry, "outcome", ["all", ...outcomes]) ?? "all" });
      const attribution = selection(entry, "answeredBy", answerChoices.map(([value]) => value)) ?? "owner";
      if (attribution !== "all") params.set("answeredBy", attribution);
      if (laneId) params.set("laneId", laneId);
      const query = selection(entry, "q")?.slice(0, 200).trim();
      const chosenCategory = selection(entry, "category", categories);
      if (query) params.set("q", query);
      if (chosenCategory) params.set("category", chosenCategory);
      const records = selectedLane && !laneId ? [] : await read(withParams("/v1/decisions", params));
      return { lanes, records, laneId, selectedLane };
    }, ({ lanes, record, records, laneId, selectedLane }) => {
      const textLane = (record) => lanes.find(({ id }) => id === record.laneId)?.name ?? record.laneId ?? "Team-wide";
      if (reading) {
        setTitle(record.title);
        pane.replaceChildren(...decisionContent(record, textLane(record)));
        return;
      }
      options(lane, [["", "All lanes"], ...lanes.map(({ slug, name }) => [slug, name]),
        ...(selectedLane && !laneId ? [[selectedLane, selectedLane]] : [])],
      lanes.find(({ id }) => id === laneId)?.slug ?? selectedLane);
      const pageRecords = records.slice(0, historyPageSize);
      list.replaceChildren();
      for (const record of pageRecords) {
        const params = new URLSearchParams({ status: "owner-history" });
        if (selectedLane) params.set("lane", selectedLane);
        const href = withParams(decisionHref("decision", record.id), params);
        const item = link("", href, "inbox-item inbox-outcome");
        const attribution = decisionAnswerLabel(record);
        item.append(el("strong", record.title, "t1"), group("span", "meta", pill(pulseAlertName(record.status)),
          ...(attribution ? [el("span", attribution)] : []), el("span", textLane(record)), age(record.history?.at ?? record.createdAt)));
        list.append(item);
      }
      pane.replaceChildren(...(pageRecords[0] ? decisionContent(pageRecords[0], textLane(pageRecords[0])) : []));
      const start = page * historyPageSize;
      showing.textContent = pageRecords.length ? `Showing ${start + 1}–${start + pageRecords.length}` : "No matching decisions";
      newer.disabled = page === 0;
      older.disabled = records.length <= historyPageSize;
      list.append(pager);
      if (pageTrigger) {
        (pageTrigger.disabled ? (pageTrigger === older ? newer : older) : pageTrigger).focus();
        pageTrigger = undefined;
      }
    });
  }

  function decisionsView(target, { itemId, itemKind, entry } = {}) {
    const savedTab = selection(entry, "status");
    if (savedTab === "owner-history") {
      ownerHistoryView(target, { itemId, entry });
      return;
    }
    const list = el("div", "", "inbox-list");
    const pane = el("section", "", "inbox-pane");
    const inbox = group("div", "inbox", list, pane);
    const reading = itemId !== undefined;
    const folders = decisionFolders;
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
      if (reading || tab === "reminders" || value === "owner-history") {
        const params = new URLSearchParams({ status: value });
        if (value === "owner-history" && laneFilter) params.set("lane", laneFilter);
        openRoute(withParams("#decisions", params));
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
    if (!reading && entry) {
      const laneReset = group("div", "lineup inbox-lane-filter");
      attachFilterClear(entry, { keys: ["lane"], desktop: laneReset, label: "Decision lane", reset: () => {
        laneFilter = "";
        updateFilters(entry, { lane: null });
        selected = undefined;
        renderInbox();
      } });
      target.append(header, laneReset, inbox);
    } else target.append(header, inbox);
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
