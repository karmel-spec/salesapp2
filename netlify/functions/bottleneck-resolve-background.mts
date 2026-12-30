/**
 * Bottleneck answers → actions. Each bottleneck card on the Planner gets an
 * answer box; Brigham writes the clarification ("288901 goes to spot 84",
 * "yes the Bösendorfer really spans 42+45", "that serial is 2783600") and
 * this function has Claude translate the answers into real Store Map bridge
 * writes (moves, phases, tracks…), updates or clears the resolved bottleneck
 * entries on the proposal, and banks any standing rules in the Scheduling
 * Rules tab. Same training loop as the schedule notes — answers become
 * actions, actions get logged under Brigham's name.
 *
 *   POST {key, nonce, items: [{title, body, answer}], by}
 *   BACKGROUND function — result lands in the "adjust-results" blob store
 *   under the nonce; the Planner polls adjust-result?nonce=…
 *   → {ok, executed: [...], bottlenecks_updated, rules_saved, questions}
 *
 * Env: ANTHROPIC_API_KEY, STOREMAP_TEAM_PIN (+ Google service account)
 */
import * as crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { logAdjustment, denverStamp } from "./lib/adjust-log";
import { normalizeBottlenecks } from "./_blp-sched-lib.mts";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("bottleneck-resolve-background");

const SHEET_ID = "11RoeVRETag5rZYX6_tEH-rf6x8JL0JeZU0P5AT0WI-I";
const RULES_TAB = "Scheduling Rules";
const BRIDGE = "https://script.google.com/macros/s/AKfycbxY4BKnr_Tr0iCTc9itCWhNYLvgszmkI1IoYSkbBWpyAqRtWI-yaUkJQjcVdgG58KXt/exec";
const STORE_API = "https://blpstoremap.netlify.app/api/data";
const MODEL = process.env.ADJUST_MODEL || "claude-sonnet-5";
const APP_KEY = process.env.BLP_APP_ACCESS_KEY || "pianoman";

let tokenCache: { token: string; exp: number } | null = null;
async function googleToken(): Promise<string> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
  const key = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.exp > now + 60) return tokenCache.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT" });
  const claims = b64({ iss: email, scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}` }) });
  const json = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: json.access_token, exp: now + json.expires_in };
  return json.access_token;
}
async function appendRules(rules: string[], by: string) {
  if (!rules.length) return;
  const t = await googleToken();
  await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(`'${RULES_TAB}'!A1`)}:append?valueInputOption=RAW`,
    { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: JSON.stringify({ values: rules.map(r => [denverStamp(), r, by]) }) });
}
async function bridgeOnce(body: Record<string, unknown>) {
  const r = await fetch(BRIDGE, { method: "POST", redirect: "follow",
    headers: { "content-type": "text/plain;charset=utf-8" },
    // The bridge accepts the team PIN, the app key, or a verified Google
    // sign-in. STOREMAP_TEAM_PIN was missing/stale in the Netlify env, so
    // every executed action came back "unauthorized" for everyone (Mark
    // 9/11) — the app key is always accepted, so send both.
    body: JSON.stringify({ pin: APP_KEY, key: APP_KEY, ...body }) });
  let j: any = null;
  try { j = await r.json(); } catch { j = { error: "bridge answered with a non-JSON page (deploying?)" }; }
  return j;
}
// the bridge serves its generic ping ({ok:true, service}) for a few minutes
// after each deploy WITHOUT running the action — that read as ✓ before
// (12:20 run today). Retry through it; never count it as success.
async function bridge(body: Record<string, unknown>) {
  let last: any = null;
  for (let a = 0; a < 4; a++) {
    const j = await bridgeOnce(body);
    last = j;
    // a real answer — not the generic ping, not Google's HTML error page
    if (!(j && j.service && !j.error) && !(j && /non-JSON page/.test(String(j.error || "")))) return j;
    await new Promise(r => setTimeout(r, 3000 * (a + 1)));
  }
  return last && last.error ? last : { error: "the Google bridge is mid-deploy — try again in a minute" };
}

const ALLOWED = new Set(["move", "setphase", "setdone", "settrack", "setcabinetry", "queue",
  "settype", "setpayplan", "setkeys", "markduplicate", "unmarkduplicate", "note"]);   // note → a dated 📝 Piano Notes line (appends; never the Scope of Work)

/* Phases this flow may never set unattended (Walter 9/17). "Delivered" does not
 * just change a dropdown — the bridge physically relocates the row below the
 * SOLD divider and the piano leaves the map. Hallet Davis 1700946 went that way
 * on Sep 11 when an answer of Mark's was read as "this one was delivered", and
 * nobody noticed for six days. Every other phase is a dropdown someone can put
 * back in seconds; these two are not, so they become a job for a human. The
 * prompt says so too — this is the guard that does not depend on the model. */
const HUMAN_ONLY_PHASES = new Set(["delivered", "sold"]);

/* No phase advances from this flow (Mark 11/23). P.S. Wick 29908 was moved
 * Refinishing → QC & Assembly on an answer that only said its hardware was back,
 * and its owner got a "refinishing is done" email draft. A piano moves FORWARD
 * only when the person doing the work (or a manager) moves it on its card —
 * usually through a mini-QC. Moving forward = into a work phase later than the
 * current one, or out of a parking state (Waiting on …, Paused, In Queue,
 * Player Piano Work…) into any work phase; marking phases done (setdone) is an
 * advance too. Those become a followup for a human. Moving BACK, or into a
 * waiting / parking state, still runs. */
const WORK_PHASES = ["New Arrival - Admin", "Assessment", "CAP", "PRSB - Downbearing", "PRSB - Notching and Pins",
  "Lacquer Soundboard", "Restringing", "Chip Tuning", "DHRT", "1st Tuning", "Refinishing", "QC & Assembly",
  "2nd Tuning", "Exit Prep - Admin", "Delivered"];
const isAdvance = (from: string, to: string) => {
  const ti = WORK_PHASES.indexOf(String(to || "").trim());
  if (ti < 0) return false;                       // into a waiting / parking state
  const fi = WORK_PHASES.indexOf(String(from || "").trim());
  return fi < 0 || ti > fi;                       // out of parking, or later in the sequence
};

export default async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  // every exit writes the result blob so the polling UI always hears back
  const nonce = String(body.nonce || "");
  const finish = async (o: unknown, status = 200) => {
    if (nonce) { try { await getStore("adjust-results").setJSON(nonce, o); } catch (e) { /* blob store down */ } }
    return json(o, status);
  };
  if ((body.key || "") !== APP_KEY) return finish({ error: "unauthorized" }, 403);
  if (!process.env.ANTHROPIC_API_KEY) return finish({ error: "AI key not configured yet (Netlify env ANTHROPIC_API_KEY)" }, 500);
  const items = (body.items || []).filter((i: any) => String(i.answer || "").trim());
  if (!items.length) return finish({ error: "no answers provided" }, 400);

  // grounding: live piano list + current proposal
  let pianos: any[] = [];
  try {
    const d = await (await fetch(STORE_API)).json();
    pianos = (d.pianos || []).filter((p: any) => p.active && p.serial);
  } catch { return finish({ error: "Store Map unreachable" }, 502); }
  const roster = pianos.map(p => `${p.serial} | ${String(p.summary).slice(0, 36)} | map ${p.location} | ${p.phase || "-"}`).join("\n");
  let plan: any = null;
  // bridge only, with retries (see schedule-adjust-background 9/11); a plan
  // for a week that is already over is not touched
  // Walter 10/2: at 12:39 all three reads hit Google's HTML page, the run went
  // on without a plan, executed its card actions, told the Planner "Answers
  // processed", and the board kept every question. Now: more patient reads,
  // and with no plan the run STOPS before touching anything — the Planner
  // keeps the typed answers so one more tap retries the whole thing.
  for (let a = 0; a < 6 && !plan; a++) {
    try {
      const j = await (await fetch(BRIDGE + "?fn=proposal&_=" + Date.now(), { redirect: "follow", signal: AbortSignal.timeout(45000) })).json();
      if (j.ok) plan = typeof j.plan === "string" ? JSON.parse(j.plan) : j.plan;
    } catch {}
    if (!plan && a < 5) await new Promise(r => setTimeout(r, 5000 * (a + 1)));
  }
  if (!plan) return finish({ error: "Couldn't load the current plan from the Google bridge (it is answering with its error page right now) — nothing was changed and your answers are still in the boxes. Try again in a minute." }, 503);
  if (plan.weekStart && new Date(plan.weekStart + "T00:00:00-06:00").getTime() < Date.now() - 6 * 86400000) {
    return finish({ error: "The stored proposal is for " + (plan.week || plan.weekStart) + " — that week is over, so answers can't be applied to it." }, 409);
  }

  const tools = [{
    name: "resolution",
    description: "Turn Brigham's bottleneck answers into concrete actions.",
    input_schema: { type: "object", properties: {
      actions: { type: "array", items: { type: "object", properties: {
        action: { type: "string", enum: [...ALLOWED] },
        serial: { type: "string", description: "EXACT serial from the piano list" },
        newLocation: { type: "string" }, phase: { type: "string" }, note: { type: "string" },
        phases: { type: "array", items: { type: "string" } },
        tracks: { type: "array", items: { type: "string" } },
        cabinetry: { type: "string" }, position: { type: "integer" },
        type: { type: "string" }, plan: { type: "string" }, keys: { type: "string" },
        why: { type: "string", description: "which answer this implements" },
      }, required: ["action", "serial", "why"] } },
      bottleneck_updates: { type: "array", items: { type: "object", properties: {
        title: { type: "string", description: "existing bottleneck title (exact)" },
        resolved: { type: "boolean" },
        new_body: { type: "string", description: "ONLY when part of the original question is still open: the open part, worded as what is still needed. Never a restatement of the answer." },
      }, required: ["title", "resolved"] } },
      rules_extracted: { type: "array", items: { type: "string" } },
      followups: { type: "array", items: { type: "string" }, description: "things a HUMAN still must do (e.g. edit the Store Map sheet layout, add a Piano Log row with owner info Claude doesn't have)" },
      questions: { type: "array", items: { type: "string" } },
    }, required: ["actions", "bottleneck_updates", "rules_extracted"] } }];
  const sys = "You turn Brigham's answers to shop bottleneck questions into Store Map actions for Brigham "
    + "Larson Pianos. Only act on what an answer explicitly resolves — never guess serials (they must "
    + "come from the piano list) and never invent actions beyond the answers. Actions you cannot express "
    + "with the allowed bridge actions (sheet layout changes, adding brand-new pianos, emails) go in "
    + "followups for a human. Phases must be one of: New Arrival - Admin, Assessment, CAP, PRSB - Downbearing, "
    + "PRSB - Notching and Pins, Lacquer Soundboard, Restringing, Chip Tuning, DHRT, 1st Tuning, Refinishing, "
    + "QC & Assembly, 2nd Tuning, Exit Prep - Admin, In Queue, Paused, Player Piano Work, For Sale, Sale Pending, "
    + "Post Sale QC, Waiting on Brigham, Waiting on Curtis Harper, Waiting on Customer, Waiting on OTHER. "
    + "NEVER set a phase of \"Delivered\" or \"Sold\" — those take a piano off the map and a human must do "
    + "them. If an answer says a piano was delivered or sold, put it in followups instead. "
    + "NEVER MOVE A PIANO FORWARD (Mark 11/23): do not set a later work phase, do not move a piano out of a waiting / "
    + "parking state into a work phase, and do not mark phases done (setdone). The technician or a manager advances a "
    + "piano on its card when the work is finished. 'The hardware is back', 'parts arrived', 'the plate is done' do NOT "
    + "mean the current phase is finished. When an answer suggests a piano is ready to move on, add a followup worded "
    + "\"Advance <serial> to <phase> on its card once the current work is done\" and use a note for the fact itself. "
    + "Moving a piano BACK or into a Waiting / Paused state is allowed when the answer says so. "
    + "Use action \"note\" with a `note` field to add a dated line to a piano's notes — only for a fact about the PIANO "
    + "(a part arrived, a problem found, a client decision); never schedule information (who is assigned, which days, "
    + "lanes, bumps) — that belongs in the plan, not on the card. "
    + "Answers that state lasting policy go in rules_extracted. "
    + "YOU CANNOT CHANGE ANYONE'S SCHEDULE (Mark 10/30): when an answer says to assign / reassign / schedule / move a "
    + "technician (\"assign her to Schaeffer 23910 - Restring\"), do NOT claim it as an action — add a followup worded "
    + "exactly \"Add a schedule note — <Tech>: <what to schedule>\" so the manager runs it through Apply adjustments. "
    + "A card action's `why` says what that card action does, never the schedule change. "
    + "CLEARING ITEMS (Mark 11/6: 'Ivers & Pond 72472' stayed on the board with its body replaced by his answer): "
    + "if an answer settles the question the item asked, mark it resolved: true — EVEN WHEN a schedule-note followup "
    + "or another human followup comes out of it (the followups list carries those; the item does not need to stay up "
    + "as a reminder). Use resolved: false with new_body ONLY when part of the original question is genuinely still "
    + "open (e.g. 'bridges done, still waiting on the client's decal decision'), and then new_body says what is still "
    + "open — never just your restatement of the answer. An item you would only rewrite into the answer itself is resolved. "
    + "A '🏆 Sale notes — <piano> (CAP|PRSB)' item (Mark 12/1) is resolved by ANY manager answer to it — confirmed, handled, assigned, or not applicable; "
    + "if the answer names work to schedule or a part to order, put that in followups and still mark the item resolved. "
    + "A '🔧 Showroom service — <piano>' item (Mark 12/30) works the same way: any answer resolves it. When the answer names a "
    + "technician, the followup is \"Add a schedule note — <Tech>: <make> <serial> - Showroom repair (<the problem>)\", with the day if one was given.";
  const userMsg = "BOTTLENECKS AND BRIGHAM'S ANSWERS:\n"
    + items.map((i: any) => `• ${i.title}\n  Context: ${i.body}\n  ANSWER: ${i.answer}`).join("\n\n")
    + `\n\nPIANO LIST:\n${roster}`;

  const ai = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 8000, system: sys, tools,
      tool_choice: { type: "tool", name: "resolution" },
      messages: [{ role: "user", content: userMsg }] }) });
  const aj = await ai.json();
  const tu = (aj.content || []).find((c: any) => c.type === "tool_use");
  if (!tu) return finish({ error: "AI failed: " + (aj.error?.message || "no output") }, 502);
  const out = tu.input;

  // execute bridge actions
  const user = { name: String(body.by || "Brigham") + " (bottleneck answers)" };
  const executed: string[] = [];
  for (const a of out.actions || []) {
    if (!ALLOWED.has(a.action)) { executed.push(`✗ ${a.action}: not allowed`); continue; }
    if (a.action === "setphase" && HUMAN_ONLY_PHASES.has(String(a.phase || "").trim().toLowerCase())) {
      const want = String(a.phase || "").trim();
      (out.followups = out.followups || []).push(
        `Set ${a.serial} to "${want}" by hand if that is right — ${a.why || "from a bottleneck answer"} `
        + `(automation can't take a piano off the map)`);
      executed.push(`⏸ setphase ${a.serial} → ${want}: needs a human`);
      continue;
    }
    const p = pianos.find(x => x.serial === a.serial);
    if (!p) { executed.push(`✗ ${a.serial}: unknown serial`); continue; }
    // the guard that does not depend on the model (Mark 11/23): no advances
    if ((a.action === "setphase" && isAdvance(p.phase, a.phase)) || a.action === "setdone") {
      const what = a.action === "setdone" ? `mark ${(a.phases || []).join(", ") || "phases"} done` : `move it to "${a.phase}"`;
      (out.followups = out.followups || []).push(
        `${a.serial}: ${what} on its card if the work is really finished — ${a.why || "from a bottleneck answer"} (the answers run never advances a piano)`);
      executed.push(`⏸ ${a.action} ${a.serial}${a.phase ? " → " + a.phase : ""}: left for a person (no advances from answers)`);
      continue;
    }
    // the roster lists spots as "map 73", and on 12/4 the model copied that
    // whole text as the new spot: Knabe 42340 was moved "73 → map 73", a spot
    // the map doesn't know, so it showed up in the attic (Mark 12/9). Strip the
    // label; a move to the spot it is already in is no move at all.
    if (a.action === "move") {
      a.newLocation = String(a.newLocation || "").replace(/^\s*(?:map|spot)\s*#?\s*/i, "").trim();
      if (!a.newLocation) { executed.push(`✗ move ${a.serial}: no spot given`); continue; }
      if (a.newLocation.toLowerCase() === String(p.location || "").trim().toLowerCase()) {
        executed.push(`· move ${a.serial}: already at ${a.newLocation}`);
        continue;
      }
    }
    const { action, serial, why, ...rest } = a;
    // "note" (the AI's most common ask — Mark 9/11 saw "note: not allowed")
    // → APPENDS a dated line to the card's 📝 Piano Notes. Never the Scope of
    // Work: setscopenote REPLACES that whole cell, and on 10/30 the answers
    // runs wiped 21 cards' Scope Notes (🏆 sale lines, the Labrousse's mouse
    // nest…) with schedule sentences (Mark 10/30)
    const j = action === "note"
      ? await bridge({ action: "pianonote", serial, row: p.row, user, note: String(a.note || "").slice(0, 300) })
      : await bridge({ action, serial, row: p.row, user, ...rest });
    const ok = j.ok || j.moved;
    // name the card action itself (Mark 10/30): "✓ Reassignment of Lupita per answer" was a
    // card note, and read as if her schedule had moved
    const did = action === "note" ? `card note on ${serial}` : action === "setphase" ? `phase ${serial} → ${a.phase}` : `${action} ${serial}`;
    executed.push(`${ok ? "✓" : "✗"} ${did}${why ? " — " + why : ""}${ok ? "" : ": " + (j.error || "failed")}`);
    await new Promise(r => setTimeout(r, 350));
  }

  /* Update proposal bottlenecks.
   *
   * Matching used to be an exact string compare between the title the model
   * returned and the stored one, with no report of a miss (Walter 9/18). One
   * different character — a curly apostrophe, an em dash for a hyphen, a
   * trimmed word, a "RESOLVED:" prefix — and the item silently survived
   * forever, while the caller was still told "bottlenecks updated: N", since
   * N counted what the MODEL returned rather than what actually matched.
   * That is why the Manager Clarification list filled up with items that were
   * answered rounds ago.
   *
   * Now: titles are normalised before matching, anything the model marked
   * resolved that STILL does not match is reported instead of dropped, and an
   * item whose own title already says RESOLVED is retired on sight. */
  const normTitle = (t: unknown) => String(t ?? "")
    .replace(/^\s*(✅|⚠|RESOLVED|DONE|CLOSED)[:\s—–-]*/i, "")   // its own status prefix
    .replace(/[\u2018\u2019\u201B]/g, "'").replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")                            // every dash to "-"
    .replace(/\s+/g, " ").trim().toLowerCase();

  let planSaved = false;
  let bResolved = 0, bRewritten = 0, bAutoDropped = 0;
  const bUnmatched: string[] = [];
  if (plan && (out.bottleneck_updates || []).length) {
    const ups = new Map((out.bottleneck_updates as any[]).map(u => [normTitle(u.title), u]));
    const matched = new Set<string>();
    plan.bottlenecks = normalizeBottlenecks(plan.bottlenecks)
      .filter((b: string[]) => {
        const k = normTitle(b[0]);
        const u = ups.get(k);
        if (u) matched.add(k);
        if (u?.resolved) { bResolved++; return false; }
        // answered in an earlier round, renamed rather than removed
        if (/^\s*(✅|RESOLVED|DONE|CLOSED)\b/i.test(String(b[0] || ""))) { bAutoDropped++; return false; }
        return true;
      })
      .map((b: string[]) => {
        const u = ups.get(normTitle(b[0]));
        if (u && u.new_body) { bRewritten++; return [b[0], u.new_body]; }
        return b;
      });
    for (const [k, u] of ups) {
      if (!matched.has(k) && u?.resolved) bUnmatched.push(String(u.title || "(untitled)"));
    }
    try {
      const sv = await bridge({ action: "saveproposal", week: plan.week, weekStart: plan.weekStart,
        plan: JSON.stringify(plan), user });
      planSaved = !!sv.ok;
    } catch { /* pending bridge update */ }
  }
  await appendRules(out.rules_extracted || [], String(body.by || "Brigham"));

  await logAdjustment({ by: String(body.by || "Brigham"), kind: "bottleneck answers",
    input: items.map((i: any) => `${i.title} → ${i.answer}`).join("\n"),
    outcome: [...executed,
      ...(bResolved ? [`bottlenecks cleared: ${bResolved}`] : []),
      ...(bAutoDropped ? [`bottlenecks retired (title already said resolved): ${bAutoDropped}`] : []),
      ...(bRewritten ? [`bottlenecks rewritten: ${bRewritten}`] : []),
      ...bUnmatched.map((t) => `⚠ could not match a resolved bottleneck to any on the board: "${t}"`),
      ...(out.followups || []).map((f: string) => "for a human: " + f)].join("\n"),
    rules: out.rules_extracted || [], questions: out.questions || [],
    saved: (out.bottleneck_updates || []).length ? planSaved : true,
    saveErr: (out.bottleneck_updates || []).length && !planSaved ? "plan save failed" : "" });

  return finish({ ok: true, executed, planSaved,
    // what actually changed on the board, not what the model asked for
    bottlenecks_updated: bResolved + bRewritten + bAutoDropped,
    bottlenecks_cleared: bResolved, bottlenecks_rewritten: bRewritten,
    bottlenecks_retired: bAutoDropped, bottlenecks_unmatched: bUnmatched,
    rules_saved: out.rules_extracted || [], followups: out.followups || [],
    questions: out.questions || [] });
};
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "POST, OPTIONS" };
function json(o: unknown, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });
}
