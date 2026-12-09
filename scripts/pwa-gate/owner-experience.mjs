const forbiddenCopy = /\b(?:exact[\s\p{Pd}]*priced|source[\s\p{Pd}]*reported|coverage|metered|digest[\s\p{Pd}]*tokens)\b/iu;
const rawIdentifier = /(?:\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b(?:PR|pull request)\s*#?\d+\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)\b|\b(?:\d+\.\d+\s*\/\s*\d+(?:\.\d+)?|\d+\s*\/\s*\d+\.\d+)\b)/iu;
const freshnessLabel = /(?:^|[·,]\s*)(?:updated\b|as\s*of\b|synced\b)|(?:^|\s)·\s*stale\s*$/iu;
const iconLigatures = new Set(["cost", "home", "search", "settings", "menu", "close", "refresh"]);

export function visibleIconNameFindings(elements) {
  return elements.flatMap(({ className = "", text = "" }) => {
    const token = text.trim().toLowerCase();
    return /(?:material-icons|material-symbols|icon-font)/iu.test(className) && iconLigatures.has(token)
      ? [`visible icon name: ${token}`] : [];
  });
}

export function ownerContentFindings(texts) {
  return texts.flatMap(({ area, text }) => {
    const findings = [];
    if (forbiddenCopy.test(text)) findings.push(`${area}: internal pricing wording`);
    if (rawIdentifier.test(text)) findings.push(`${area}: raw identifier, timestamp, or ratio`);
    return findings;
  });
}

export function amberPaint(colors) {
  return colors.some((color) => {
    const match = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/u.exec(color);
    if (!match) return false;
    const [r, g, b, alpha] = match.slice(1).map((value) => Number(value ?? 1));
    return r >= 130 && g >= 70 && g <= 210 && b <= 120 && r > g && g > b && alpha > 0;
  });
}

export function freshnessFindings({ header = [], cards = [] }) {
  const findings = [];
  const headerStates = new Map();
  for (const [area, items] of [["header", header], ["cards", cards]]) {
    for (const item of items) {
      if (!item.source || !["fresh", "stale"].includes(item.state)) {
        findings.push(`${area}: freshness source/state missing`);
        continue;
      }
      if (area === "header") {
        const states = headerStates.get(item.source) ?? new Set();
        states.add(item.state);
        headerStates.set(item.source, states);
      } else {
        const states = headerStates.get(item.source);
        if (states && (states.size !== 1 || !states.has(item.state))) {
          findings.push(`${item.source}: header/cards freshness disagrees`);
        }
      }
      if (item.state === "fresh" && (item.marker || (item.label && freshnessLabel.test(item.label.trim())))) {
        findings.push(`${item.source}: fresh item has freshness chrome`);
      }
      if (item.state === "stale" && (item.tag !== "BUTTON" || item.type !== "button" ||
          !item.ariaLabel || !item.detail || !item.amber)) {
        findings.push(`${item.source}: stale marker is not an accessible amber detail button`);
      }
    }
  }
  return findings;
}

export function freshnessTextFindings(texts) {
  return texts.filter(({ text, state }) => state !== "stale" && freshnessLabel.test(text.trim()))
    .map(({ area }) => `${area}: freshness label is visible`);
}

export function duplicateMetricFindings(cards) {
  const metrics = new Map();
  for (const { metric, name } of cards) {
    const names = metrics.get(metric) ?? [];
    names.push(name);
    metrics.set(metric, names);
  }
  return [...metrics].filter(([, names]) => names.length > 1)
    .map(([metric, names]) => `duplicate metric ${metric}: ${names.join(", ")}`);
}

export function spendContextFindings(routes) {
  return routes.flatMap(({ route, header, cards, headerFreshnessLabels = [], cardFreshnessLabels = [] }) => {
    const findings = [];
    for (const field of ["period", "timeZone"]) {
      if (header[field]?.length !== 1) findings.push(`${route}: header has ${header[field]?.length ?? 0} ${field} labels`);
    }
    if (cards.period?.length) findings.push(`${route}: period appears in the body`);
    if (cards.timeZone?.some((zone) => header.timeZone?.includes(zone)) || new Set(cards.timeZone ?? []).size < (cards.timeZone ?? []).length) {
      findings.push(`${route}: timezone repeated in the body`);
    }
    if (headerFreshnessLabels.length) findings.push(`${route}: freshness labels appear in the header`);
    if (cardFreshnessLabels.length) findings.push(`${route}: freshness labels appear in cards`);
    return findings;
  });
}

export function decisionEmptyFindings({ pendingCount, recentCount, waitingBar, recentHeading,
  recentItems, ownerItems, coaseItems, waitingLines, statusPills, compactControl, oversizedTitle,
  blankBelowViewportRatio }) {
  if (pendingCount !== 0) return [];
  if (recentCount === 0) {
    return recentHeading || recentItems > 0 ? ["empty history must not show Recently decided"] : [];
  }
  const findings = [];
  if (blankBelowViewportRatio > 0.5) {
    findings.push("Decisions leaves more than half the viewport blank despite available history");
  }
  if (!waitingBar || waitingLines !== 1) findings.push("missing one-line Nothing waiting for you bar");
  if (!recentHeading || recentItems < 1) findings.push("missing Recently decided items");
  if (ownerItems < 1 || coaseItems < 1) findings.push("Recently decided must include owner and Coase items");
  if (!statusPills) findings.push("recent decisions need outcome/status pills");
  if (!compactControl) findings.push("missing compact Pending · Recent · All control");
  if (oversizedTitle) findings.push("oversized Pending title duplicates the folder control");
  return findings;
}

export function alertFindings(alerts, now) {
  return alerts.flatMap(({ title, clipped, severity, dueAt }) => {
    const findings = [];
    if (clipped || /…|\.\.\.$/u.test(title)) findings.push("alert title is truncated");
    if (rawIdentifier.test(title)) findings.push("alert title exposes a raw identifier or timestamp");
    if (severity?.toLowerCase() === "critical" && dueAt && Date.parse(dueAt) - now > 7 * 86_400_000) {
      findings.push("future alert due more than 7 days away is Critical");
    }
    return findings;
  });
}

export function spacingFindings(cards) {
  const tops = cards.map(({ top }) => top).filter(Number.isFinite);
  if (tops.length < 2) return [];
  const minimum = Math.min(...tops);
  return cards.filter(({ top }) => Number.isFinite(top) && Math.abs(top - minimum) > 8)
    .map(({ page }) => `${page}: card top spacing differs by more than 8px`);
}

export function refreshFindings({ frames, safeAreaTop, fastVisibleFrames, firstVisibleMs, fadeSteps, fadeIncreases, finalVisible }) {
  const findings = [];
  if (!frames.length || frames.some(({ viewport, left, right, top, bottom, barBottom, height, clipped }) =>
    viewport !== 390 || Math.abs(left) > 1 || Math.abs(right - viewport) > 1 || height < 1 || height > 4 ||
    clipped || top < safeAreaTop || Math.abs(bottom - barBottom) > 1)) {
    findings.push("line lacked thin, unclipped edge-to-edge geometry below the safe area");
  }
  if (fastVisibleFrames !== 0) findings.push("fast refresh flashed a progress line");
  if (!Number.isFinite(firstVisibleMs) || firstVisibleMs < 240 || firstVisibleMs > 420) {
    findings.push("slow refresh did not first paint around 300ms");
  }
  if (fadeSteps < 3 || fadeIncreases || finalVisible) findings.push("line did not fade out after completion");
  return findings;
}
