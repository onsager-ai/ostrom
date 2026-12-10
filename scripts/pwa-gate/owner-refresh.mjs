import assert from "node:assert/strict";
import { refreshFindings } from "./owner-experience.mjs";

const syntheticInset = 47;
export async function emulateOwnerSafeArea(context, page) {
  const session = await context.newCDPSession(page);
  await session.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: syntheticInset, topMax: syntheticInset, right: 0, bottom: 0, left: 0 },
  });
}

async function observeRefresh(page, hash) {
  return page.evaluateHandle((hash) => {
    const insetProbe = document.createElement("div");
    insetProbe.style.cssText = "position:fixed;visibility:hidden;padding-top:env(safe-area-inset-top)";
    document.body.append(insetProbe);
    const inset = parseFloat(getComputedStyle(insetProbe).paddingTop);
    insetProbe.remove();
    const frames = [];
    let released = null;
    let request;
    const start = (event) => {
      if (!event.target.closest(`#mobile-nav a[href="${hash}"]`)) return;
      const started = performance.now();
      const topbar = document.querySelector(".topbar");
      function frame() {
        const line = document.querySelector("#sync-line");
        const box = line.getBoundingClientRect();
        const { left, right, top, bottom, height } = box;
        const style = getComputedStyle(line);
        let opacity = height > 0 && style.visibility === "visible" ? 1 : 0;
        let clipped = false;
        for (let ancestor = line; ancestor; ancestor = ancestor.parentElement) {
          const computed = getComputedStyle(ancestor);
          opacity *= Number(computed.opacity);
          if (ancestor === line) continue;
          const bounds = ancestor.getBoundingClientRect();
          clipped ||= (computed.overflowX !== "visible" && (left < bounds.left - 1 || right > bounds.right + 1))
            || (computed.overflowY !== "visible" && (top < bounds.top - 1 || bottom > bounds.bottom + 1));
        }
        const animation = line.getAnimations({ subtree: true }).find((entry) =>
          entry.playState === "running" && entry.effect.getTiming().iterations === Infinity);
        const paint = [style, getComputedStyle(line, "::before"), getComputedStyle(line, "::after")];
        frames.push({
          ms: Math.round(performance.now() - started),
          opacity: Number(opacity.toFixed(3)),
          painted: paint.some(({ backgroundImage, backgroundColor }, index) =>
            (index === 0 || paint[index].content !== "none") &&
            (backgroundImage !== "none" || !["transparent", "rgba(0, 0, 0, 0)"].includes(backgroundColor))),
          geometry: { left, right, top, bottom, height, viewport: innerWidth, barBottom: topbar.getBoundingClientRect().bottom, clipped },
          phase: animation?.effect.getComputedTiming().progress ?? null,
          position: paint.map(({ backgroundPosition, transform }) => `${backgroundPosition} ${transform}`).join("|"),
        });
        request = requestAnimationFrame(frame);
      }
      request = requestAnimationFrame(frame);
      window.removeEventListener("click", start, true);
    };
    window.addEventListener("click", start, true);
    return {
      markReleased() { released = frames.at(-1)?.ms ?? 0; },
      stop() {
        window.removeEventListener("click", start, true);
        cancelAnimationFrame(request);
        return { frames, released, inset, standalone: matchMedia("(display-mode: standalone)").matches };
      },
    };
  }, hash);
}

async function navigationRefresh(page, hash, delay) {
  const hosts = new URL("/v1/hosts", page.url()).href;
  const fetched = await page.request.get(hosts);
  assert(fetched.ok(), `Refresh control needs a successful preview response (${fetched.status()})`);
  const observer = await observeRefresh(page, hash);
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const intercept = async (route) => {
    held.resolve();
    await release.promise;
    await route.fulfill({ response: fetched });
  };
  await page.route(hosts, intercept, { times: 1 });
  try {
    const completed = page.waitForResponse((response) => response.url() === hosts && response.ok());
    await Promise.all([
      Promise.race([held.promise, completed.then(() => { throw new Error("Preview refresh was not held"); })]),
      page.locator(`#mobile-nav a[href="${hash}"]`).click(),
    ]);
    if (delay) await page.waitForTimeout(delay);
    await observer.evaluate((trace) => trace.markReleased());
    release.resolve();
    assert.equal(await (await completed).finished(), null, "Held preview response did not complete");
    await page.locator(`#view[data-view-ready="${hash.slice(1)}"]`).waitFor();
    // Continue observing after the response to see the whole fade or a late flash.
    await page.waitForTimeout(650);
    return await observer.evaluate((trace) => trace.stop());
  } finally {
    release.resolve();
    await page.unroute(hosts, intercept);
    await observer.evaluate((trace) => trace.stop()).catch(() => {});
    await observer.dispose();
  }
}

export async function ownerRefreshPresentation(page, _settings, state) {
  await page.locator("#sync-line").waitFor({ state: "hidden" });
  const fast = await navigationRefresh(page, "#lanes", 0);
  const slow = await navigationRefresh(page, "#home", 670);
  const visible = ({ opacity, painted }) => opacity > 0.01 && painted;
  const active = slow.frames.filter(visible);
  const moving = active.filter(({ ms, phase }) => ms < slow.released && phase !== null);
  const fade = slow.frames.filter(({ ms, opacity, painted }) => ms >= slow.released && painted && opacity > 0.01 && opacity < 0.99);
  state.progress = {
    environment: "Chromium mobile browser emulation",
    standalone: slow.standalone,
    safeAreaTop: slow.inset,
    fast: { released: fast.released, visibleFrames: fast.frames.filter(visible).length, sampled: fast.frames.length },
    slow: {
      released: slow.released, firstVisible: active[0]?.ms ?? null, geometry: active[0]?.geometry ?? null,
      end: slow.frames.at(-1)?.opacity ?? null,
      motion: moving.filter((_, index) => index % 4 === 0).slice(0, 12).map(({ ms, position, phase }) => ({ ms, position, phase })),
      fade: fade.slice(0, 16).map(({ ms, opacity }) => ({ ms, opacity })),
    },
  };
  const findings = refreshFindings({
    frames: active.map(({ geometry }) => geometry),
    safeAreaTop: slow.inset,
    fastVisibleFrames: state.progress.fast.visibleFrames,
    firstVisibleMs: state.progress.slow.firstVisible,
    fadeSteps: new Set(fade.map(({ opacity }) => opacity)).size,
    fadeIncreases: fade.some(({ opacity }, index) => index && opacity > fade[index - 1].opacity + 0.02),
    finalVisible: slow.frames.length > 0 && visible(slow.frames.at(-1)),
  });
  if (slow.inset !== syntheticInset) findings.push("browser did not apply the nonzero safe-area inset");
  if (fast.frames.length < 10 || slow.frames.length < 20) findings.push("not enough painted frames");
  if (fast.released > 180) findings.push("fast control missed the delay window");
  if (new Set(moving.map(({ position }) => position)).size < 5) findings.push("line did not show continuous indeterminate motion");
  assert.equal(findings.length, 0, findings.join("\n"));
}
