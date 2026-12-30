/**
 * Store Map — PHASE CHECKLISTS + MINI-QC LOOP (CAP pilot, Brigham 9/3).
 *
 * GET  ?key&serial&phase          → checklist content (Phase Checklists tab,
 *                                   cached 10 min) + per-piano check state +
 *                                   any open QC request for serial+phase
 * POST {key, op:'check',   serial, phase, step, done, by}
 * POST {key, op:'request', serial, piano, phase, next_phase, by, note?}
 *        note (Mark 12/3): the tech's notes for the inspector — kept in
 *        verdicts._tech, shown on the rail, sent in the inspector's text,
 *        and (DHRT → 1st Tuning) put on the tuning the pass books
 *        → creates a pending QC request (one per serial+phase) and texts
 *          the shop manager a deep link; escalation cron covers silence.
 * POST {key, op:'verdict', id, item, verdict:'pass'|'fail', note, manager}
 * POST {key, op:'finalize', id, outcome:'pass'|'rework', manager, pin}
 *        pass   → advance the phase via the durable relay + text the tech
 *        rework → task-board card with the failed items + text the tech
 */
import * as crypto from "node:crypto";
import { loadSettings } from "./app-settings.mts";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("phase-qc");

const SHEET_ID = "11RoeVRETag5rZYX6_tEH-rf6x8JL0JeZU0P5AT0WI-I";
const APP_URL = "https://blpstoremap.netlify.app";
const ALLOW = [APP_URL, "http://localhost:8641"];

let tokenCache: { token: string; exp: number } | null = null;
async function googleToken(): Promise<string> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
  const key = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!email || !key) throw new Error("service account env not set");
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.exp > now + 60) return tokenCache.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT" });
  const claims = b64({ iss: email, scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}` }),
  });
  if (!res.ok) throw new Error("token " + res.status);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: j.access_token, exp: now + j.expires_in };
  return j.access_token;
}

function sb() {
  const key = process.env.SUPABASE_SERVICE_KEY || "";
  return { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" };
}
const SB = () => process.env.SUPABASE_URL || "";

function cors(origin: string | null) {
  const o = origin && ALLOW.includes(origin) ? origin : ALLOW[0];
  return { "access-control-allow-origin": o, "access-control-allow-headers": "content-type",
    "content-type": "application/json" };
}
const json = (o: unknown, headers: Record<string, string>, status = 200) =>
  new Response(JSON.stringify(o), { status, headers });

let clCache: { at: number; rows: string[][]; gloss: string[][] } | null = null;
async function checklistRows(): Promise<{ rows: string[][]; gloss: string[][] }> {
  if (clCache && Date.now() - clCache.at < 600000) return clCache;
  const t = await googleToken();
  const ranges = ["'Phase Checklists'!A2:J500", "'Glossary'!A2:C300"];
  const r = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchGet?` +
      ranges.map((x) => "ranges=" + encodeURIComponent(x)).join("&"),
    { headers: { Authorization: "Bearer " + t } });
  const d = (await r.json()) as { valueRanges: Array<{ values?: string[][] }> };
  // v[10] = the row's number in the sheet (kept before blank rows are dropped):
  // column J "Show after row #" refers to it (Hunter 111026rawlings14)
  const rows = (d.valueRanges[0]?.values || []).map((v, n) => { const w = v.slice(0, 10); while (w.length < 10) w.push(""); w.push(String(n + 2)); return w; })
    .filter((v) => v[0]);
  const gloss = (d.valueRanges[1]?.values || []).filter((v) => v[0] && v[1]);
  clCache = { at: Date.now(), rows, gloss };
  return clCache;
}

// every mini-QC text names the piano AND its serial (Walter 9/28)
const label = (piano: unknown, serial: unknown) =>
  String(piano || "").trim() ? `${String(piano).trim()} #${serial}` : `#${serial}`;
async function textByName(name: string, message: string) {
  try {
    await fetch("https://blpsalesapp.netlify.app/.netlify/functions/request-notify", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: process.env.BLP_APP_ACCESS_KEY || "", name, message }),
    });
  } catch { /* best effort */ }
}

// The rework text is short: rework is needed, and a link that opens the piano's
// card with the "Needs rework" list popped up on it (Mark 12/30).
export function reworkText(q: Record<string, any>, manager: string): string {
  const by = String(manager || "").split(" ")[0];
  return `🔁 Rework needed: ${label(q.piano, q.serial)} (${q.phase}${by ? `, mini-QC by ${by}` : ""}). `
    + `See what to fix: ${APP_URL}/#piano=${encodeURIComponent(String(q.serial || ""))}&rework`;
}

export default async (req: Request) => {
  const headers = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("", { headers });
  const APP_KEY = process.env.BLP_APP_ACCESS_KEY || "";
  if (!SB() || !process.env.SUPABASE_SERVICE_KEY) return json({ error: "not configured" }, headers, 503);

  if (req.method === "GET") {
    const u = new URL(req.url);
    if ((u.searchParams.get("key") || "") !== APP_KEY) return json({ error: "unauthorized" }, headers, 401);
    const serial = u.searchParams.get("serial") || "";
    const phase = u.searchParams.get("phase") || "";
    const { rows, gloss } = await checklistRows();
    // Post Sale QC (Brigham 9/8): the pre-delivery final QC uses the SAME
    // worksheet wording as QC & Assembly, but its checks/requests are kept
    // under their own phase so the original showroom QC record stays intact
    // 9/17: the Phase Checklists rows now carry the NEW PRSB names. Requests
    // filed under the retired names (e.g. a mini-QC opened before the rename)
    // still find their items through the reverse alias.
    const ITEM_ALIAS: Record<string, string> = {
      "Post Sale QC": "QC & Assembly",
      "PRSBa - Pre-Plate": "PRSB - Downbearing",
      "PRSBb - Plate In": "PRSB - Notching and Pins",
    };
    const itemsPhase = ITEM_ALIAS[phase] || phase;
    const inOrder = rows.filter((v) => v[0] === itemsPhase)
      .map((v, i) => ({ i, kind: v[1] || "work", variant: (v[2] || "all").toLowerCase(),
        section: v[3] || "", text: v[4] || "", detail: v[5] || "",
        handbook: v[6] || "", video: v[7] || "", photo: v[8] || "",
        row: Number(v[10]) || 0, after: Number(v[9]) || 0 }));
    // A NEW step is always added at the BOTTOM of the tab: every check-off is
    // saved under the step's position among its phase's rows (`i`), so a row
    // inserted mid-list would slide every later tick onto the wrong step.
    // Column J "Show after row #" then says where it is DISPLAYED — right
    // after that sheet row. `i` never changes (Hunter 111026rawlings14: the
    // CAP downbearing check before the plate comes out). Unknown row → stays
    // at the end.
    const items = inOrder.filter((x) => !x.after);
    const movers = inOrder.filter((x) => x.after);
    for (let m = movers.length - 1; m >= 0; m--) {
      const at = items.findIndex((y) => y.row === movers[m].after);
      if (at >= 0) items.splice(at + 1, 0, movers[m]); else items.push(movers[m]);
    }
    // the steps come from the sheet; check-offs + mini-QC requests from
    // Supabase. Supabase unreachable (11/6–11/9) made this whole call hang 30 s
    // and every checklist read 0/0 (Mark 11/9, 110926hales77) — now the steps
    // always come back and checksUnavailable says the ticks couldn't be read
    let checks: unknown[] = [], request: unknown = null, checksUnavailable = false;
    if (serial) {
      try {
        const [cr, qr] = await Promise.all([
          fetch(`${SB()}/rest/v1/phase_checks?serial=eq.${encodeURIComponent(serial)}&phase=eq.${encodeURIComponent(phase)}`, { headers: sb(), signal: AbortSignal.timeout(5000) }),
          fetch(`${SB()}/rest/v1/qc_requests?serial=eq.${encodeURIComponent(serial)}&phase=eq.${encodeURIComponent(phase)}&status=in.(pending,rework)&order=id.desc&limit=1`, { headers: sb(), signal: AbortSignal.timeout(5000) }),
        ]);
        if (!cr.ok || !qr.ok) throw new Error("supabase " + cr.status + "/" + qr.status);
        checks = await cr.json();
        request = ((await qr.json()) as unknown[])[0] || null;
      } catch (e) {
        checksUnavailable = true;
        console.warn("[phase-qc] check-offs unavailable:", String((e as Error).message || e).slice(0, 120));
      }
    }
    return json({ ok: true, items, checks, request, checksUnavailable,
      glossary: gloss.map((v) => ({ term: v[0], def: v[1], img: v[2] || "" })) }, headers);
  }

  let p: Record<string, any>;
  try { p = await req.json(); } catch { return json({ error: "bad json" }, headers, 400); }
  if (p.key !== APP_KEY) return json({ error: "unauthorized" }, headers, 401);
  const op = String(p.op || "");
  const now = new Date().toISOString();

  if (op === "check") {
    const row = { serial: String(p.serial), phase: String(p.phase), step: Number(p.step) };
    // ok:true ONLY when Supabase took it (Mark 11/11, 111126hales84): the Store
    // Map keeps every tick on the phone until this says so, and re-sends it when
    // the database is back. The untick used to answer ok even when it failed.
    try {
      if (p.done) {
        const r = await fetch(`${SB()}/rest/v1/phase_checks?on_conflict=serial,phase,step`, {
          method: "POST", headers: { ...sb(), Prefer: "resolution=merge-duplicates,return=minimal" }, signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ ...row, done_by: String(p.by || ""), at: now,
            skipped: !!p.skipped, note: String(p.note || "").slice(0, 200) }),
        });
        if (!r.ok) return json({ error: "save failed " + r.status }, headers, 502);
      } else {
        const r = await fetch(`${SB()}/rest/v1/phase_checks?serial=eq.${encodeURIComponent(row.serial)}&phase=eq.${encodeURIComponent(row.phase)}&step=eq.${row.step}`,
          { method: "DELETE", headers: sb(), signal: AbortSignal.timeout(8000) });
        if (!r.ok) return json({ error: "untick failed " + r.status }, headers, 502);
      }
    } catch (e) {
      return json({ error: "checklist database unreachable: " + String((e as Error).message || e).slice(0, 80) }, headers, 503);
    }
    return json({ ok: true }, headers);
  }

  if (op === "withdraw") {
    // a piano delivered with a mini-QC still pending (Mark 9/28, Weber 33045):
    // the request is moot — mark it withdrawn so the queue and the map glow
    // let go of it, without a verdict
    const r = await fetch(`${SB()}/rest/v1/qc_requests?serial=eq.${encodeURIComponent(String(p.serial))}&status=eq.pending`, {
      method: "PATCH", headers: { ...sb(), Prefer: "return=representation" },
      body: JSON.stringify({ status: "withdrawn", manager: String(p.by || "delivery").slice(0, 60), updated: new Date().toISOString() }) });
    let rows = r.ok ? ((await r.json()) as unknown[]) : [];
    if (!r.ok) {
      // the status column may not accept a new value — then the moot request
      // is simply removed; nothing was decided on it
      const d = await fetch(`${SB()}/rest/v1/qc_requests?serial=eq.${encodeURIComponent(String(p.serial))}&status=eq.pending`, {
        method: "DELETE", headers: { ...sb(), Prefer: "return=representation" } });
      rows = d.ok ? ((await d.json()) as unknown[]) : [];
      if (!d.ok) return json({ error: "withdraw failed " + r.status + "/" + d.status }, headers, 502);
    }
    return json({ ok: true, withdrawn: rows.length }, headers);
  }
  if (op === "request") {
    // the tech's notes for the inspector (Mark 12/3: Garrett's damper note on
    // Conover 4329 had nowhere to go with the request)
    const techNote = String(p.note || "").trim().slice(0, 300);
    const techEntry = techNote ? { _tech: { note: techNote, by: String(p.by || ""), at: now } } : {};
    // one pending request per serial+phase
    const ex = await (await fetch(`${SB()}/rest/v1/qc_requests?serial=eq.${encodeURIComponent(p.serial)}&phase=eq.${encodeURIComponent(p.phase)}&status=eq.pending&limit=1&select=id,verdicts`, { headers: sb() })).json() as Array<{ id: number; verdicts?: Record<string, unknown> }>;
    if (ex.length) {
      // asked again with a note: the note joins the open request
      if (techNote) await fetch(`${SB()}/rest/v1/qc_requests?id=eq.${ex[0].id}`, {
        method: "PATCH", headers: sb(), body: JSON.stringify({ verdicts: { ...(ex[0].verdicts || {}), ...techEntry }, updated: now }),
      }).catch(() => {});
      return json({ ok: true, id: ex[0].id, existing: true }, headers);
    }
    const ins = await fetch(`${SB()}/rest/v1/qc_requests`, {
      method: "POST", headers: { ...sb(), Prefer: "return=representation" },
      body: JSON.stringify({ serial: String(p.serial), piano: String(p.piano || ""),
        phase: String(p.phase), next_phase: String(p.next_phase || ""), requested_by: String(p.by || ""),
        ...(techNote ? { verdicts: techEntry } : {}) }),
    });
    if (!ins.ok) return json({ error: "queue failed " + ins.status }, headers, 502);
    const id = ((await ins.json()) as Array<{ id: number }>)[0].id;
    // TRAINING PERIOD (Brigham 9/3 → 10/3): Brigham performs EVERY mini-QC
    // himself to train the managers; Karmel is copied on each request so she
    // can video the inspection for the training library. After 10/3 requests
    // go back to the shop manager.
    // inspector + video-copy + escalation window come from the Settings page
    // PRSB requests (both halves, and the retired PRSBa/PRSBb names) text
    // Matthew first (Mark 10/27); escalation still goes to qc_escalate_to
    let inspector = "Mark Hales", videoCopy = "", escMin = "30";
    try {
      const st = (await loadSettings()).settings;
      inspector = st.qc_inspector || inspector;
      if (/^PRSB/i.test(String(p.phase))) inspector = st.qc_inspector_prsb || "Matthew Wessman";
      videoCopy = st.qc_video_copy || "";
      escMin = st.qc_escalate_minutes || escMin;
    } catch { /* defaults */ }
    const who = String(p.by || "a tech").split(" ")[0];
    const what = `${p.phase} on ${label(p.piano, p.serial)}`;
    const noteTxt = techNote ? ` ${who}'s note: "${techNote.length > 200 ? techNote.slice(0, 200).trimEnd() + "…" : techNote}"` : "";
    await textByName(inspector,
      `🔍 Mini-QC requested — ${what} by ${who}.${noteTxt} Inspect: ${APP_URL}/#qc=${id} (escalates after ${escMin} min of shop hours)`);
    if (videoCopy) await textByName(videoCopy,
      `🎥 Mini-QC to video for manager training — ${inspector} was just asked to inspect ${what} (requested by ${who}). ${APP_URL}/#qc=${id}`);
    return json({ ok: true, id }, headers);
  }

  if (op === "verdict") {
    const r0 = await (await fetch(`${SB()}/rest/v1/qc_requests?id=eq.${Number(p.id)}&select=verdicts`, { headers: sb() })).json() as Array<{ verdicts: Record<string, unknown> }>;
    if (!r0.length) return json({ error: "no such request" }, headers, 404);
    const v = r0[0].verdicts || {};
    v[String(p.item)] = { verdict: p.verdict === "pass" ? "pass" : "fail",
      note: String(p.note || "").slice(0, 1000), by: String(p.manager || ""), at: now };
    const r = await fetch(`${SB()}/rest/v1/qc_requests?id=eq.${Number(p.id)}`, {
      method: "PATCH", headers: sb(),
      body: JSON.stringify({ verdicts: v, manager: String(p.manager || ""), updated: now }),
    });
    return r.ok ? json({ ok: true, verdicts: v }, headers) : json({ error: "save failed" }, headers, 502);
  }

  if (op === "finalize") {
    const rows = await (await fetch(`${SB()}/rest/v1/qc_requests?id=eq.${Number(p.id)}`, { headers: sb() })).json() as any[];
    if (!rows.length) return json({ error: "no such request" }, headers, 404);
    const q = rows[0];
    const outcome = p.outcome === "pass" ? "passed" : "rework";
    // manager's overall note (Brigham 9/17) — kept with the verdicts, sent to the tech
    const genNote = String(p.note || "").trim().slice(0, 1500);
    // the text relay caps a message at 1200 chars — a long note is shortened
    // there and kept in full on the card / in the app (Jacob 10/5)
    const smsNote = (more: string) => !genNote ? "" : " Note: " + (genNote.length > 700 ? genNote.slice(0, 700).trimEnd() + "… " + more : genNote);
    const verdicts = { ...((q.verdicts || {}) as Record<string, unknown>) };
    if (genNote) verdicts._note = { note: genNote, by: String(p.manager || ""), at: now };
    await fetch(`${SB()}/rest/v1/qc_requests?id=eq.${Number(p.id)}`, {
      method: "PATCH", headers: sb(),
      body: JSON.stringify({ status: outcome, manager: String(p.manager || ""), updated: now, verdicts }),
    });
    const first = String(q.requested_by || "").split(" ")[0] || "team";
    // keep the scorecard's QC Log fed: record the inspection outcome there too
    fetch("https://script.google.com/macros/s/AKfycbxY4BKnr_Tr0iCTc9itCWhNYLvgszmkI1IoYSkbBWpyAqRtWI-yaUkJQjcVdgG58KXt/exec", {
      method: "POST", headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ pin: "pianoman", action: "miniqc", serial: q.serial, phase: q.phase,
        result: outcome === "passed" ? "pass" : "fix",
        note: outcome === "passed" ? "mini-QC rail pass" : "rework assigned",
        user: { name: String(p.manager || "Mini-QC"), email: "" } }),
    }).catch(() => {});
    const tech = ((q.verdicts || {}) as Record<string, any>)._tech as { note?: string; by?: string } | undefined;
    if (outcome === "passed") {
      // advance the phase through the durable relay (loss-proof)
      await fetch("https://blpsalesapp.netlify.app/.netlify/functions/pianolog-write", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ relayKey: APP_KEY, pin: String(p.pin || "pianoman"), action: "setphase",
          serial: q.serial, phase: q.next_phase,
          // owner update (Brigham 10/28): the bridge passes this flag to the Client Portal, which drafts
          // the "<phase> complete" email with this phase's team photos into info@ Drafts
          miniQcPassed: true, qcManager: String(p.manager || ""), qcNote: genNote,
          user: { name: (p.manager || "Manager") + " (mini-QC pass)", email: "" } }),
      }).catch(() => {});
      // 1st Tuning books itself on a DHRT pass (Mark 12/3). The relay saves most phase
      // changes straight to the sheet, so the bridge's setphase never sees this pass —
      // Conover 4329 passed 12/3 and no tuning was booked. Ask the bridge directly:
      // 'tune' hands back an existing upcoming tuning instead of booking a second, and
      // it sends no texts or emails, so a repeat is harmless.
      if (/^1st tuning$/i.test(String(q.next_phase || "").trim())) {
        await fetch("https://script.google.com/macros/s/AKfycbxY4BKnr_Tr0iCTc9itCWhNYLvgszmkI1IoYSkbBWpyAqRtWI-yaUkJQjcVdgG58KXt/exec", {
          method: "POST", redirect: "follow", headers: { "content-type": "text/plain;charset=utf-8" },
          body: JSON.stringify({ pin: "pianoman", action: "tune", serial: q.serial, phase: "1st Tuning", shopwork: true,
            notes: "Booked automatically when the " + String(q.phase || "phase") + " mini-QC passed"
              + (p.manager ? " (" + String(p.manager) + ")" : "") + "."
              // the tech's note at the request goes to the tuner (Mark 12/3)
              + (tech && tech.note ? "\n\nNote from " + (String(tech.by || q.requested_by || "the tech").split(" ")[0]) + " (" + String(q.phase || "") + "): " + String(tech.note) : ""),
            user: { name: (p.manager || "Manager") + " (mini-QC pass)", email: "" } }),
          signal: AbortSignal.timeout(20000),
        }).catch(() => {});
      }
      // CAP passed (Mark 11/18): the plate screws and the visible hardware are off
      // the piano and Korban's — both card statuses go to "in the hardware queue",
      // unless they are already further along. CAP is a rebuild phase; refurbish
      // pianos (techs buff their own hardware) never come through here.
      if (String(q.phase || "").trim() === "CAP") {
        const hwSet = (extra: Record<string, unknown>) => fetch("https://blpsalesapp.netlify.app/.netlify/functions/pianolog-write", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ relayKey: APP_KEY, pin: String(p.pin || "pianoman"), action: "setplatehw", serial: q.serial,
            user: { name: (p.manager || "Manager") + " (CAP mini-QC pass)", email: "" }, ...extra }) }).catch(() => {});
        await hwSet({ plateHwStatus: "In buffing queue", unless: ["In buffing queue", "Buffed", "Not needed"] });
        await hwSet({ visibleHwStatus: "In hardware queue", unless: ["In hardware queue", "Out for plating", "Done", "Not needed"] });
      }
      // REFURB mini-QC passed (Mark 11/18): on a refurb-only piano the technician has
      // already done the hardware by this point — plate screws polished in place,
      // pedals and pedal rods taken off and buffed — so the card's two hardware rows
      // are marked done ("Buffed" / "Done"; the card shows them as done by the refurb
      // tech). Refurb-only = Refurbish on the track and nothing but Refurbish /
      // Player Rebuild; Refurbish + Refinish is Korban's and is left alone. The
      // track is read from the map feed; if it can't be read nothing is changed.
      if (String(q.phase || "").trim() === "Action Problems and Hammer Prep") {
        try {
          const dr = await fetch("https://blpstoremap.netlify.app/api/data?nc=" + Date.now(), { signal: AbortSignal.timeout(15000) });
          const dj = await dr.json() as { pianos?: Array<{ serial?: string; track?: string; active?: boolean }> };
          const pn = (dj.pianos || []).find(x => x.active && String(x.serial || "").trim().toLowerCase() === String(q.serial || "").trim().toLowerCase());
          const tr = String((pn && pn.track) || "").split(",").map(t => t.trim()).filter(Boolean)
            .map(t => /^(old\s*)?player(\s*rebuild)?$/i.test(t) ? "Player Rebuild" : t);
          if (tr.some(t => /^refurbish$/i.test(t)) && tr.every(t => /^(refurbish|player rebuild)$/i.test(t))) {
            const hwDone = (extra: Record<string, unknown>) => fetch("https://blpsalesapp.netlify.app/.netlify/functions/pianolog-write", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ relayKey: APP_KEY, pin: String(p.pin || "pianoman"), action: "setplatehw", serial: q.serial,
                user: { name: (p.manager || "Manager") + " (refurb mini-QC pass)", email: "" }, ...extra }) }).catch(() => {});
            await hwDone({ plateHwStatus: "Buffed", unless: ["Buffed", "Not needed"] });
            await hwDone({ visibleHwStatus: "Done", unless: ["Done", "Not needed"] });
          }
        } catch { /* feed unreadable — leave the card as it is */ }
      }
      await textByName(q.requested_by,
        `✅ Mini-QC PASSED — ${q.phase} on ${label(q.piano, q.serial)} (${String(p.manager || "manager").split(" ")[0]}). Phase advanced to ${q.next_phase}. Nice work.${smsNote("(full note in the app)")}`);
    } else {
      const failed = Object.entries((q.verdicts || {}) as Record<string, any>)
        .filter(([k, v]) => k !== "_note" && v.verdict === "fail")
        .map(([k, v]) => `✗ ${k}${v.note ? " — " + v.note : ""}`);
      // notes left on items that PASSED reach the tech too (Mark 12/30: "recheck
      // damper spoons" on Schaeffer 23910 was on neither the card nor the text)
      const also = Object.entries((q.verdicts || {}) as Record<string, any>)
        .filter(([k, v]) => k[0] !== "_" && v && v.verdict === "pass" && String(v.note || "").trim());
      await fetch("https://blpsalesapp.netlify.app/.netlify/functions/taskboard-write", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: APP_KEY, op: "add", owner: q.requested_by,
          text: `🔁 REWORK — ${q.phase} on ${label(q.piano, q.serial)} (mini-QC by ${String(p.manager || "").split(" ")[0]}):\n` +
            (failed.join("\n") || "see manager")
            + (also.length ? "\n\nAlso check:\n" + also.map(([k, v]) => `• ${String(v.note).trim()} (${k})`).join("\n") : "") + (genNote ? "\n\n📝 " + genNote : ""),
          serial: q.serial, from: String(p.manager || "Mini-QC"),
          user: { name: p.manager || "Mini-QC", email: "" } }),
      }).catch(() => {});
      await textByName(q.requested_by, reworkText(q, String(p.manager || "")));
    }
    return json({ ok: true, status: outcome }, headers);
  }

  return json({ error: "bad op" }, headers, 400);
};
