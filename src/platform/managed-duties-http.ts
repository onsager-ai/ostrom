// The host supplies a trusted session resolver.
import { PlatformConflictError, PlatformForbiddenError, PlatformValidationError } from "./errors.ts";
import type { DutyPrincipal, managedDuties } from "./managed-duties.ts";

type Service = ReturnType<typeof managedDuties>;
const root = "/duties";
const api = "/v1/duties/";
const headers = { "cache-control": "no-store" };
const escape = (s: unknown) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function page(service: Service, actor: DutyPrincipal, selected: string | null) {
  const state = service(actor, "status");
  if (!("history" in state) || !state.history) throw new PlatformForbiddenError();
  const { history, targets, head, intended, intendedValid, scope, binding, now } = state;
  const row = selected ? history.find(r => r.revision === Number(selected)) : history[0];
  if (selected && !row) throw new PlatformValidationError("Unknown revision");
  const preview = row && service(actor, "preview", { revision: row.revision });
  const edit = actor.role === "editor";
  const time = '<label>Effective time (UTC)<input name="effectiveAt" value="' + escape(now) + '" required></label>';
  const base = '<input type="hidden" name="base" value="' + head + '">';
  const label = (r: typeof history[number]) => r.enabled ? "Triage overdue objectives" : "No overdue triage";
  const review = row && preview && "outcomes" in preview && preview.outcomes ? `
    <h2>Preview R${row.revision}</h2><strong>${label(row)}</strong>
    <p>Coordinator · ${escape(row.binding ?? "Unresolved")}<br>Effective no earlier than ${escape(row.effectiveAt)}</p>
    <p>Reviewed targets · ${escape(row.targets.join(", "))}</p>
    <details><summary>Exact policy</summary><code>${escape(JSON.stringify(row.agents))}</code></details>
    <p>Permissions, owners, deadlines and holds stay unchanged.</p>
    <p>Matched ${preview.coverage.matched} · Held ${preview.coverage.held} · Clear ${preview.coverage.clear} · Unknown ${preview.coverage.unknown}</p>
    ${preview.coverage.unknown && preview.coverage.unknown === preview.outcomes.length
      ? "<p>All findings are unknown. Verify deadlines, holds and assignments before relying on this advice.</p>" : ""}
    ${!preview.validBinding ? "<p>Binding or target list changed or unresolved. Verify before creating a new draft.</p>" : ""}
    <ul>${preview.outcomes.filter(o => o.outcome !== "clear").map(o =>
      `<li>${escape(o.id)} · ${o.outcome === "matched" ? "Review overdue objective" : escape(o.outcome)}</li>`).join("")}</ul>
    ${actor.role === "approver" && preview.validBinding && row.base === head && !row.publishedAt ?
      `<form method="post" action="/duties/${row.approvedAt ? "publish" : "approve"}">
        <input type="hidden" name="revision" value="${row.revision}">
        <button>${row.approvedAt ? "Publish" : "Approve"} R${row.revision}</button></form>` : ""}` : "";
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>Coordinator duties</title>
    <style>
    *{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#172839;font:16px/1.5 system-ui;overflow-wrap:anywhere}
    main{max-width:48rem;margin:auto;padding:1rem}h1,h2,p{margin:.4rem 0 .8rem}h1{font-size:1.8rem}h2{font-size:1.2rem}
    section{background:white;border:1px solid #d9e2ea;border-radius:12px;margin:1rem 0;padding:1rem}
    a{color:#035a69}ul{padding-left:1.2rem}li{padding:.3rem 0}
    button,select,input{font:inherit;max-width:100%;padding:.55rem;border-radius:6px;border:1px solid #869ba9}
    button{background:#095967;color:white;border:0;cursor:pointer}label,input,select{display:block;margin:.4rem 0}input{width:100%}
    </style><main><header>${escape(scope)} · ${escape(actor.role)}<h1>Coordinator duties</h1>
    <p>Intended now · ${intended ? "R" + intended : "None"} &nbsp; Latest publication · ${head ? "R" + head : "None"}</p>
    ${intended && !intendedValid ? "<p>Coordinator binding changed or targets no longer match. Review and publish a new revision.</p>" : ""}</header>
    <p>Current coordinator · ${escape(binding ?? "Unresolved")}</p>
    <p>Only overdue advice is supported. Primary assignments, handoff acceptance, custody,
    reporting and escalation still follow the reviewed manual rules.</p>
    ${edit ? `<section><h2>Edit responsibility</h2><form action="/duties/draft" method="post">${base}
      <label>Advisory duty<select name="enabled"><option value="true">Triage overdue objectives</option>
      <option value="false">No overdue triage</option></select></label>${time}<button>Create draft and preview</button></form></section>` : ""}
    ${review ? "<section>" + review + "</section>" : ""}
    <section><h2>Target adoption</h2><ul>${targets.map(t =>
      `<li><strong>${escape(t.id)}</strong> · ${t.online ? "Online" : "Offline"} · ${t.stale ? "Stale" : "Current"}<br>
      ${t.applied ? "Applied R" + escape(t.applied) + " at " + escape(t.appliedAt) : "No application receipt"}</li>`).join("")}</ul></section>
    <section><h2>Revision history</h2><ul>${history.map(r =>
      `<li><a href="/duties?revision=${r.revision}">R${r.revision} · ${label(r)}</a>${r.restoreFrom ? " from R" + r.restoreFrom : ""}
      <br>Draft by ${escape(r.editor)} at ${escape(r.createdAt)}
      ${r.approvedAt ? "<br>Approved by " + escape(r.approvedBy) + " at " + escape(r.approvedAt) : ""}
      ${r.publishedAt ? "<br>Published by " + escape(r.publishedBy) + " at " + escape(r.publishedAt) : ""}
      ${edit && r.publishedAt && r.revision !== head ? `<details><summary>Restore R${r.revision} in a new draft</summary>
        <form action="/duties/rollback" method="post">${base}<input type="hidden" name="restoreFrom" value="${r.revision}">
        ${time}<button>Preview rollback</button></form></details>` : ""}</li>`).join("")}</ul></section></main></html>`, {
    headers: { ...headers, "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" },
  });
}

export function dutyHandler(service: Service, authenticate: (request: Request) => DutyPrincipal | null) {
  return async (request: Request): Promise<Response> => {
    const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
    const url = new URL(request.url);
    const actor = authenticate(request);
    if (!actor) return json({ error: "Authentication required" }, 401);
    try {
      if (request.method === "GET" && url.pathname === root) return page(service, actor, url.searchParams.get("revision"));
      const form = url.pathname.startsWith(root + "/");
      if (!form && !url.pathname.startsWith(api)) return json({ error: "Not found" }, 404);
      const action = url.pathname.slice(form ? root.length + 1 : api.length);
      if (!form && request.method === "GET" && ["status", "pull", "context"].includes(action)) {
        return json(service(actor, action));
      }
      if (request.method !== "POST" || !["draft", "preview", "rollback", "approve", "publish", "receipt"].includes(action)) {
        return json({ error: "Method or operation unavailable" }, 405);
      }
      const origin = request.headers.get("origin");
      if ((form || origin !== null) && origin !== url.origin) throw new PlatformForbiddenError();
      const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (!form) {
        if (type !== "application/json") return json({ error: "Expected JSON" }, 415);
        return json(service(actor, action, await request.json()));
      }
      if (type !== "application/x-www-form-urlencoded" || !["draft", "rollback", "approve", "publish"].includes(action)) {
        return json({ error: "Invalid form" }, 400);
      }
      const input: Record<string, unknown> = Object.create(null);
      for (const [key, value] of new URLSearchParams(await request.text())) {
        if (Object.hasOwn(input, key)) throw new PlatformValidationError("Duplicate input");
        input[key] = ["base", "revision", "restoreFrom"].includes(key) && /^\d+$/.test(value) ? Number(value)
          : key === "enabled" && ["true", "false"].includes(value) ? value === "true" : value;
      }
      const result = service(actor, action, input);
      if (!("revision" in result)) throw new PlatformValidationError("Expected a revision");
      return new Response(null, { status: 303, headers: { ...headers, location: root + "?revision=" + result.revision } });
    } catch (e) {
      if (e instanceof PlatformForbiddenError) return json({ error: "Forbidden" }, 403);
      if (e instanceof PlatformConflictError) return json({ error: e.message }, 409);
      if (e instanceof PlatformValidationError || e instanceof SyntaxError) return json({ error: "Invalid request" }, 400);
      return json({ error: "Duty service unavailable" }, 503);
    }
  };
}
