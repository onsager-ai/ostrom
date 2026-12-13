  function controlView(target, { tab, entry }) {
    if (!controlTabs.some(([key]) => key === tab)) tab = "threads";
    const picker = phoneMenu("control-view-menu", "Control views", controlTabs, tab,
      (value) => openRoute(value === "threads" ? "#control?tab=threads" : `#control/${value}`), { view: true });
    topbarMenu(picker, true);
    const tabs = group("nav", "subtabs control-tabs", ...controlTabs.map(([key, label]) => {
      const item = link(label, key === "threads" ? "#control?tab=threads" : "#control/" + key);
      if (key === tab) item.setAttribute("aria-current", "page");
      return item;
    }));
    tabs.setAttribute("aria-label", "Control");
    attachFilterClear(entry, { keys: ["tab"], picker, desktop: tabs, label: "Control views", reset: () => {
      updateFilters(entry, { tab: null }, "#control");
      renderPage(true);
    } });
    const warnings = el("div");
    warnings.hidden = true;
    warnings.setAttribute("role", "status");
    const confirmation = el("div");
    confirmation.hidden = true;
    const contents = el("div");
    const authRequired = controlAuthRequired;
    analyticsTopbarView.append(tabs);
    target.append(group("div", tab === "pairing" ? "control control-pairing" : "control", warnings,
      ...(authRequired ? [note(authRequired)] : []), confirmation, contents));

    let hosts = [];
    const { confirm, clearConfirmation } = controlConfirmation(confirmation, {
      hostLabel: (id) => hosts.find((host) => host.id === id)?.hostLabel,
    });

    let hostsChanged;
    let hostsUnavailable;
    load(warnings, () => read("/v1/m4/hosts").catch((error) => {
      if (error.sessionEnded || error.cacheMiss) throw error;
      return null;
    }), (data) => {
      if (!Array.isArray(data?.hosts)) {
        hosts = [];
        clearConfirmation();
        if (hostsUnavailable) hostsUnavailable();
        else {
          warnings.hidden = false;
          warnings.replaceChildren(controlWarning(hostPairingSummary(null)));
          hostsChanged?.();
        }
        return;
      }
      hosts = data.hosts;
      const expired = hosts.some(({ expiryWarning }) => expiryWarning === "expired");
      const expiring = hosts.some(({ expiryWarning }) => expiryWarning === "expiring_soon");
      warnings.hidden = !expired && !expiring;
      const banner = controlWarning(expired ? "Host pairing expired. " : "Host token expires within 7 days. ");
      banner.append(link("Review Machine Pairing", "#control/pairing"));
      warnings.replaceChildren(banner);
      hostsChanged?.();
    }, "Loading…", (_, __, shown) => {
      if (!shown) hostsUnavailable?.();
    });
    if (tab === "threads") {
      let connector = selection(entry, "connector", ["", ...Object.keys(connectorLabels)]);
      let selectedHost = selection(entry, "host") || undefined;
      let selectedSession;
      let sessionGeneration = 0;
      const picker = el("select");
      const hostStatus = el("div");
      const sessions = el("div", "", "control-list");
      const sessionPanel = el("div", "", "control-session");
      const start = el("div", "", "control-start");
      let catalogGeneration = 0;
      const connectorOptions = [["", "All"], ...Object.entries(connectorLabels)];
      function selectConnector(value) {
        connector = value;
        updateFilters(entry, { connector });
        updatePicker();
      }
      const filters = segments(connectorOptions, connector, selectConnector, "Connector");
      attachFilterClear(entry, { keys: ["connector"], desktop: filters, label: "Connector", reset: () => {
        for (const [index, [key]] of connectorOptions.entries()) filters.children[index].setAttribute("aria-pressed", String(!key));
        selectConnector("");
      } });
      const hostField = group("div", "lineup", controlField("Host", picker));
      attachFilterClear(entry, { keys: ["host"], desktop: hostField, label: "Host", reset: () => {
        selectedHost = undefined;
        updateFilters(entry, { host: null });
        updatePicker();
      } });
      const liveHeader = filterHeader("Live sessions", "control-live-filters", "Filter live sessions",
        group("div", "stack", filters, hostField));
      const live = group("section", "control-card", liveHeader, hostStatus, sessions);
      live.className += " control-live";
      contents.replaceChildren(group("div", "control-grid control-thread-grid", live, sessionPanel, start));
      let currentSessions;
      function redrawSessions(host, records) {
        if (sameData(currentSessions, records)) return;
        currentSessions = records;
        const selected = records.find(({ sessionId }) => sessionId === selectedSession) ?? records[0];
        selectedSession = selected?.sessionId;
        function choose(session) {
          clearConfirmation();
          selectedSession = session.sessionId;
          for (const [index, item] of [...sessions.children].entries()) item.setAttribute("aria-pressed", String(records[index] === session));
          sessionPanel.replaceChildren(controlSessionForm(host, session, confirm, reload));
        }
        sessions.replaceChildren(...records.map((record) => {
          const item = button(record.title, () => choose(record), "btn-ghost");
          item.setAttribute("aria-pressed", String(record === selected));
          return item;
        }));
        if (!records.length) sessions.append(note("No live sessions."));
        sessionPanel.replaceChildren(...(selected ? [controlSessionForm(host, selected, confirm, reload)] : []));
      }
      async function reload(reset = false) {
        const host = hosts.find(({ id }) => id === selectedHost);
        hostStatus.replaceChildren(...(host ? [controlHostStatus(host)] : []));
        const generation = ++sessionGeneration;
        if (reset === true) {
          clearConfirmation();
          currentSessions = undefined;
          selectedSession = undefined;
          sessionPanel.replaceChildren();
          start.replaceChildren();
          catalogGeneration++;
        }
        if (!host || controlUnavailable(host)) {
          sessions.replaceChildren(note(host ? controlUnavailable(host) : "No hosts match this filter."));
          return;
        }
        const path = controlHostPath(host.id);
        if (reset === true) sessions.replaceChildren(note("Loading sessions…"));
        if (reset === true) {
          const catalog = catalogGeneration;
          start.replaceChildren(note("Loading projects and models…"));
          void Promise.all([read(path + "/projects"), read(path + "/models")]).then(([{ projects }, { providers }]) => {
            if (catalog === catalogGeneration && start.isConnected) start.replaceChildren(controlStartForm(host, projects, providers, confirm,
              ({ session }) => { selectedSession = session.sessionId; currentSessions = undefined; void reload(); }));
          }).catch((error) => {
            if (catalog === catalogGeneration && start.isConnected) start.replaceChildren(note(errorMessage(error)));
          });
        }
        try {
          const { sessions: records } = await read(path + "/sessions");
          if (generation !== sessionGeneration || !contents.isConnected) return;
          redrawSessions(host, records);
        } catch (error) {
          if (generation === sessionGeneration && contents.isConnected) {
            currentSessions = undefined;
            sessions.replaceChildren(note(errorMessage(error)));
          }
        }
      }
      let selectedAccess;
      const hostAccess = (host) => host && [controlUnavailable(host), host.accessCeiling];
      function updatePicker() {
        const options = hosts.filter((host) => !connector || host.connectorKind === connector);
        picker.replaceChildren(...options.map(({ id, hostLabel }) => {
          const option = el("option", hostLabel);
          option.value = id;
          return option;
        }));
        picker.disabled = options.length === 0;
        const previous = selectedHost;
        const preferredHost = selection(entry, "host");
        selectedHost = options.some(({ id }) => id === preferredHost) ? preferredHost : options[0]?.id;
        picker.value = selectedHost ?? "";
        const host = options.find(({ id }) => id === selectedHost);
        const access = hostAccess(host);
        const reset = previous !== selectedHost || !sameData(access, selectedAccess);
        selectedAccess = access;
        void reload(reset);
      }
      picker.addEventListener("change", () => {
        const host = hosts.find(({ id }) => id === picker.value);
        selectedHost = host?.id;
        updateFilters(entry, { host: selectedHost });
        selectedAccess = hostAccess(host);
        void reload(true);
      });
      hostsChanged = updatePicker;
    } else if (tab === "pairing") {
      const pending = el("div", "", "stack");
      const settings = el("div", "", "stack");
      const hostsList = group("div", "stack", note("Loading pairing status…"));
      const pendingHosts = el("div", "", "stack");
      const pendingHostsCard = controlCard("Pending & Unlinked Hosts", pendingHosts);
      pendingHostsCard.hidden = true;
      hostsUnavailable = () => {
        warnings.hidden = true;
        pendingHostsCard.hidden = true;
        hostsList.replaceChildren(controlWarning(hostPairingSummary(null)));
      };
      const handoff = el("div", "", "stack");
      const clearHandoff = () => {
        setBusy(handoff, false);
        handoff.replaceChildren();
      };
      const label = el("input");
      label.required = true;
      label.maxLength = 200;
      const endpoint = el("input");
      endpoint.required = true;
      endpoint.type = "url";
      const connector = controlSelect(Object.entries(connectorLabels));
      const method = controlSelect([["oauth", "Browser approval"], ["code", "12-character host code"]]);
      trackFields(label, endpoint, connector, method);
      const startPair = controlAction("Pair machine", () => {
        if (!label.reportValidity() || !endpoint.reportValidity()) return;
        if (!label.value.trim()) {
          clearHandoff();
          handoff.replaceChildren(controlWarning("Enter a machine label."));
          return;
        }
        const url = URL.parse(endpoint.value);
        if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
          clearHandoff();
          handoff.replaceChildren(controlWarning("Enter an HTTPS endpoint URL without credentials, query or fragment."));
          return;
        }
        const markSaved = submittedFields(label, endpoint, connector, method);
        void confirm("Start pairing", "/v1/m4/hosts/pair/start", "pair_start", {
          hostLabel: label.value, endpointUrl: url.href, connectorKind: connector.value, method: method.value,
        }, (result) => { markSaved(); showChallenge(result); }, { targetLabel: label.value.trim() });
      }, authRequired, "btn-primary");
      const connectorNote = note("");
      connector.addEventListener("change", () => {
        startPair.disabled = Boolean(authRequired || connector.value !== "t3");
        connectorNote.textContent = connector.value === "t3" ? "" : "Pairing is unavailable for this connector.";
      });
      contents.replaceChildren(group("div", "stack",
        group("div", "control-grid", controlCard("Pending Host Connectors", pending), controlCard("Credential expiry cap", settings)),
        group("div", "control-grid", controlCard("Paired hosts", hostsList),
        controlCard("Pair new machine", note("Legacy OAuth pairing (retires Dec 9)"), controlField("Label", label), controlField("HTTPS endpoint URL", endpoint),
          controlField("Connector", connector), controlField("Pairing method", method), note("Access ceiling · approval-required"),
          startPair, connectorNote, handoff)), pendingHostsCard));

      // These owner-only reads can fail independently of the public host list.
      function loadOwnerCard(card, path, render, onError) {
        load(card, () => read(path).catch((error) => ({ error })), ({ error, ...data }) => {
          if (error) {
            card.replaceChildren(loadError(errorMessage(error)));
            onError();
          } else render(data);
        });
      }
      let pendingKey;
      let countdowns = [];
      function updateCountdowns() {
        const now = Date.now();
        for (const { deadline, expiry, approve, deny } of countdowns) {
          const remaining = deadline - now;
          expiry.textContent = remaining > 0 ? "Expires in " + duration(remaining) : "Pairing request expired";
          approve.disabled = deny.disabled = Boolean(authRequired) || remaining <= 0;
        }
      }
      if (mountingView) mountingView.updateCountdowns = updateCountdowns;
      loadOwnerCard(pending, connectorPairingsPath, ({ pairings }) => {
        const targets = hosts.filter((host) => isOutbound(host) &&
          (host.status === "unlinked" || host.expiryWarning === "expired"));
        const key = [pairings, targets.map(({ id, hostLabel, connectorKind }) => [id, hostLabel, connectorKind])];
        if (sameData(pendingKey, key)) return;
        pendingKey = key;
        countdowns = [];
        pending.replaceChildren(...pairings.map(({ userCode, hostLabel, connectorKind, detectedTools, keyFingerprint, expiresAt }) => {
          const eligible = targets.filter((host) => host.connectorKind === connectorKind);
          const rePair = controlSelect([["", "Add a new host"], ...eligible.map(({ id, hostLabel }) => [id, "Re-pair " + hostLabel])]);
          trackFields(rePair);
          const expiry = el("time", "", "muted");
          expiry.setAttribute("datetime", expiresAt);
          expiry.title = expiresAt;
          function review(operation, label) {
            const hostId = operation === "approve" ? rePair.value : "";
            const target = eligible.find(({ id }) => id === hostId);
            const targetLabel = userCode + (target ? " · Re-pair " + target.hostLabel : "");
            return confirm(label, connectorPairingsPath + "/" + operation, "connector_pair_" + operation,
              { userCode, ...(hostId ? { hostId } : {}) }, submittedFields(rePair), { targetLabel, keyFingerprint });
          }
          const approve = controlAction("Approve pairing", () => review("approve", "Approve pairing"), authRequired, "btn-primary");
          const deny = controlAction("Deny", () => review("deny", "Deny pairing"), authRequired, "btn-ghost btn-danger");
          countdowns.push({ deadline: Date.parse(expiresAt), expiry, approve, deny });
          return group("article", "control-audit-row", fingerprint(keyFingerprint),
            note("Compare this fingerprint with the one shown on the host before approving."),
            group("div", "lineup", el("strong", userCode), expiry),
            note("Self-reported label: " + hostLabel),
            note("Self-reported tools: " + (detectedTools.join(", ") || "None reported")),
            ...(eligible.length ? [controlField("Pair with", rePair)] : []),
            group("div", "lineup", approve, deny));
        }));
        if (!pairings.length) pending.append(note("No pending host connectors. Run ostrom connect on a machine to pair."));
        updateCountdowns();
      }, () => { pendingKey = undefined; countdowns = []; });

      const cap = el("strong");
      const capAudit = note("");
      const days = el("input");
      days.type = "number";
      days.step = "1";
      days.required = true;
      trackFields(days);
      const capError = note("");
      capError.setAttribute("role", "status");
      let currentCap;
      const capForm = group("div", "stack", cap, capAudit,
        note("Lowering the cap clamps active connector credentials immediately. Raising it applies only to new or re-approved credentials. No never-expire option."),
        group("div", "lineup", ...[7, 14, 30, 90].map((preset) => controlAction(preset + "d", () => {
          days.value = String(preset);
          trackedFields.get(days).sync();
          capError.textContent = "";
        }, authRequired))),
        controlField("Credential expiry cap (days)", days), capError,
        controlAction("Save expiry cap", () => {
          const submitted = days.value;
          const credentialTtlDays = Number(submitted);
          if (!Number.isInteger(credentialTtlDays) || credentialTtlDays < Number(days.min) || credentialTtlDays > Number(days.max)) {
            capError.textContent = `Enter a whole number from ${days.min} to ${days.max} days.`;
            days.focus();
            return;
          }
          capError.textContent = "";
          void confirm("Save expiry cap", controlSettingsPath, "credential_ttl_update", { credentialTtlDays },
            (data) => renderSettings(data, submitted), { targetLabel: `Change the global cap from ${currentCap} to ${credentialTtlDays} days.` });
        }, authRequired, "btn-primary"));
      days.disabled = Boolean(authRequired);
      function renderSettings({ credentialTtlDays, minDays, maxDays, updatedBy, updatedAt }, previous = days.defaultValue) {
        if (currentCap === undefined || days.value === previous) days.value = String(credentialTtlDays);
        acceptField(days, String(credentialTtlDays));
        currentCap = credentialTtlDays;
        days.min = String(minDays);
        days.max = String(maxDays);
        cap.textContent = `Current cap · ${credentialTtlDays} days`;
        capAudit.replaceChildren(el("span", updatedBy ? `Updated by ${updatedBy} · ` : "Default setting · Initialized "),
          timeElement(updatedAt));
        if (settings.children[0] !== capForm) settings.replaceChildren(capForm);
      }
      loadOwnerCard(settings, controlSettingsPath, renderSettings, () => { currentCap = undefined; });

      function finish(pending, proof) {
        const { hostId, action, path, challengeId, enabled } = pending;
        void confirm(action === "pair_approve" ? "Complete pairing" : enabled ? "Enable full-access" : "Revoke full-access",
          path, action, { challengeId, ...proof, ...(enabled === undefined ? {} : { enabled }) },
          clearHandoff, { hostId });
      }
      function showChallenge({ host, challenge }, enabled) {
        const hostId = host.id;
        const path = controlHostPath(hostId) + (enabled === undefined ? "/pair/complete" : "/full-access");
        const action = enabled === undefined ? "pair_approve" : enabled ? "full_access_enable" : "full_access_revoke";
        const pending = { hostId, path, action, enabled, challengeId: challenge.id };
        const summary = note(host.hostLabel + " · " + challenge.instructions);
        const cancel = button("Cancel", clearHandoff, "btn-ghost");
        if (challenge.method === "code") {
          const code = el("input");
          code.required = true;
          code.maxLength = 12;
          code.autocomplete = "off";
          code.pattern = "[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}";
          handoff.replaceChildren(summary, controlField("Host code", code), group("div", "lineup",
            controlAction("Review approval", () => {
              code.value = code.value.trim().toUpperCase();
              if (code.reportValidity()) finish(pending, { code: code.value });
            }, authRequired), cancel));
          setBusy(handoff, true);
          return;
        }
        const url = URL.parse(challenge.approvalUrl ?? "");
        const issuer = URL.parse(host.endpointUrl)?.origin;
        const state = url?.searchParams.get("state");
        const callback = URL.parse(url?.searchParams.get("redirect_uri") ?? "");
        if (!url || url.protocol !== "https:" || url.origin !== issuer || url.pathname !== "/oauth/mcp/authorize" ||
            url.username || url.password || url.hash || !state || callback?.origin !== location.origin ||
            !["/", "/preview", "/preview/"].includes(callback.pathname)) {
          clearHandoff();
          handoff.replaceChildren(controlWarning("The browser approval URL is invalid. Use a host code or check the dashboard callback configuration."));
          return;
        }
        const openApproval = controlAction("Open browser approval", () => {
          try {
            sessionStorage.setItem(pairingStorageKey, JSON.stringify({ ...pending, issuer, state }));
            location.assign(url.href);
          } catch {
            clearHandoff();
            handoff.replaceChildren(controlWarning("Browser storage is unavailable. Use a host code."));
          }
        }, authRequired, "btn-primary");
        handoff.replaceChildren(summary, group("div", "lineup", openApproval, cancel));
        setBusy(handoff, true);
      }
      if (pairingCallback) {
        const callback = pairingCallback;
        pairingCallback = null;
        handoff.append(callback.error ? controlWarning(callback.error) : note("Browser approval received."));
        if (!callback.error && !authRequired) finish(callback, callback.proof);
      }
      hostsChanged = () => {
        const pairedHosts = hosts.filter(confirmedPair);
        const pendingOrUnlinkedHosts = hosts.filter((host) => !confirmedPair(host));
        const hostRow = (host) => {
          const outbound = isOutbound(host);
          const buttonLabel = host.fullAccessOptIn ? "Revoke full-access" : "Enable full-access";
          const hostPath = controlHostPath(host.id);
          const disabled = authRequired || (!outbound && host.connectorKind !== "t3" ? "This connector is unavailable." : "");
          const fullAccessDisabled = disabled || (!host.capabilities.includes("pair_oauth") && !host.capabilities.includes("pair_code")
            ? "This connector does not support changing access." : "") || (host.status !== "reachable" || host.expiryWarning === "expired"
            || host.accessCeiling === "read-only" ? "An active writable pairing is required." : "");
          return group("div", "control-audit-row", el("strong", host.hostLabel),
            note(connectorLabels[host.connectorKind] + " · " + host.status),
            controlHostStatus(host), group("div", "lineup", pill(host.accessCeiling)),
            group("div", "lineup", ...(outbound ? [] : [controlAction(buttonLabel, () => {
              const enabled = !host.fullAccessOptIn;
              const markSaved = submittedFields(method);
              void confirm(buttonLabel, hostPath + "/full-access", enabled ? "full_access_enable" : "full_access_revoke",
                { enabled, method: method.value }, (result) => { markSaved(); showChallenge(result, enabled); }, { hostId: host.id });
            }, fullAccessDisabled)]), controlAction("Unlink host", () => confirm("Unlink host", hostPath + "/unlink",
              "unlink", {}, undefined, { hostId: host.id, secondStep: true }),
            disabled || (!host.capabilities.includes("unlink") ? "This connector does not support unlinking." :
              host.status === "unlinked" ? "This host is already unlinked." : ""))),
            ...(disabled || (!outbound && fullAccessDisabled) ? [note(disabled || fullAccessDisabled)] : []));
        };
        hostsList.replaceChildren(note(hostPairingSummary(hosts)),
          ...(pairedHosts.length ? pairedHosts.map(hostRow) : [note("No paired hosts yet.")]));
        pendingHostsCard.hidden = !pendingOrUnlinkedHosts.length;
        pendingHosts.replaceChildren(...pendingOrUnlinkedHosts.map(hostRow));
      };
    } else {
      const audit = el("div", "", "control-audit");
      contents.replaceChildren(controlCard("Who did what", audit));
      load(audit, () => read("/v1/m4/audit"), ({ entries }) => {
        audit.replaceChildren(...entries.map((entry) => {
          const host = hosts.find(({ id }) => id === entry.hostId);
          const fields = [
            ["Actor", entry.actor], ["Target", entry.detail?.decisionId ??
              [host?.hostLabel ?? entry.hostId, entry.targetSessionId].filter(Boolean).join(" / ")],
            ["Delivery", entry.deliveryMode], ["Reason", entry.reason],
          ];
          return group("article", "control-audit-row",
            group("div", "lineup", el("strong", words(entry.action)), pill(entry.outcome,
              ({ intent: "warn", succeeded: "good", blocked: "warn", failed: "err", denied: "err" })[entry.outcome])),
            note(timeElement(entry.occurredAt)),
            group("dl", "control-audit-detail", ...fields.flatMap(([key, value]) => [el("dt", key, "muted"), el("dd", value || "—")])));
        }));
        if (!entries.length) audit.append(note("No operator actions recorded."));
      });
    }
  }

  let pairingCallback = takePairingCallback();
