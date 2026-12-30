/**
 * Planner "notes → adjusted schedule" — Brigham writes adjustments and
 * standing rules beside each tech's proposed week in the Shop Manager;
 * this function has Claude revise the proposal accordingly, saves the
 * revised plan back to the Store Map bridge, and appends any standing
 * rules to the "Scheduling Rules" tab so every future weekly draft
 * (the Saturday routine) obeys them. The training loop lives in the app.
 *
 *   POST {key, nonce, notes: {techName: "..."}, global: "...", by: "Brigham"}
 *
 * BACKGROUND function: a full plan revision takes 30-90s, past the sync
 * function limit, so Netlify returns 202 immediately and the result is
 * written to the "adjust-results" blob store under the caller's nonce —
 * the Planner polls adjust-result?nonce=... to pick it up.
 *
 * Env: ANTHROPIC_API_KEY, STOREMAP_TEAM_PIN (+ Google service account, Twilio-independent)
 */
import * as crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { logAdjustment, denverStamp } from "./lib/adjust-log";
import { normalizeBottlenecks, plateHoldText, plateReadyText, tuningQueueText, rushText, deliveryContextText, fieldCalendarText, allowedTechs, doubleStaffed } from "./_blp-sched-lib.mts";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("schedule-adjust-background");

const SHEET_ID = "11RoeVRETag5rZYX6_tEH-rf6x8JL0JeZU0P5AT0WI-I";
const RULES_TAB = "Scheduling Rules";
const BRIDGE = "https://script.google.com/macros/s/AKfycbxY4BKnr_Tr0iCTc9itCWhNYLvgszmkI1IoYSkbBWpyAqRtWI-yaUkJQjcVdgG58KXt/exec";
const MODEL = process.env.ADJUST_MODEL || "claude-sonnet-5";
const APP_KEY = process.env.BLP_APP_ACCESS_KEY || "pianoman";
// Lupita is the dedicated restringer through Thanksgiving; plan weeks starting
// on or after this date schedule restringing like any other phase (Mark 11/19)
const RESTRINGER_UNTIL = "2026-11-30";

let tokenCache: { token: string; exp: number } | null = null;
async function googleToken(scope = "https://www.googleapis.com/auth/spreadsheets"): Promise<string> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
  const key = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.exp > now + 60) return tokenCache.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT" });
  const claims = b64({ iss: email, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${header}.${claims}.${signature}` }),
  });
  const json = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: json.access_token, exp: now + json.expires_in };
  return json.access_token;
}
async function sheets(path: string, method = "GET", body?: unknown) {
  const t = await googleToken();
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/${path}`,
    { method, headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
async function readRules(): Promise<string[]> {
  const j = await sheets(`values/${encodeURIComponent(`'${RULES_TAB}'!A2:C200`)}`);
  return ((j.values as string[][]) || []).map(r => r[1] || "").filter(Boolean);
}
// The techs' weekly reports (Walter 10/2): Apply only ever saw the plan, the
// notes and the rules, so "re-check the weekly report and redo his week"
// got a shrug — the reports are read by the Saturday draft alone. Now the
// latest filed column of the year tab (header ≤ tomorrow, so a Friday-dated
// column counts this week) rides along, one entry per tech.
// Year change (Mark 12/26): this year's tab first, then last year's when this
// year's has no filed week yet — a rerun on Fri 1/1/2027 read the empty 2027 tab
// and saw no reports. The year is worked out per call (a warm function kept the
// one from its cold start) and from both tabs the latest filed week wins.
async function readWeekReports(): Promise<{ label: string; byTech: Record<string, string> } | null> {
  const y0 = new Date().getFullYear();
  for (const yr of [y0, y0 - 1]) {
    const got = await readWeekReportsTab(String(yr)).catch(() => null);
    if (got) return got;
  }
  return null;
}
async function readWeekReportsTab(tab: string): Promise<{ label: string; byTech: Record<string, string> } | null> {
  const j = await sheets(`values/${encodeURIComponent(`'${tab}'!A1:CZ60`)}`);
  const rows: string[][] = (j.values || []) as string[][];
  if (!rows.length) return null;
  const hdr = rows[0];
  const limit = Date.now() + 86400000;
  let best = -1, bestT = -Infinity;
  hdr.forEach((h, i) => {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(String(h || "").trim());
    if (!m) return;
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const t = new Date(y, Number(m[1]) - 1, Number(m[2])).getTime();
    const filled = rows.slice(1).some(r => String(r[i] || "").trim());
    if (t <= limit && t > bestT && filled) { bestT = t; best = i; }
  });
  if (best < 0) return null;
  const byTech: Record<string, string> = {};
  rows.slice(1).forEach(r => {
    const n = String(r[0] || "").trim(), v = String(r[best] || "").trim();
    if (n && v) byTech[n] = v.length > 1400 ? v.slice(0, 1400) + " …" : v;
  });
  return { label: String(hdr[best]), byTech };
}
async function appendRules(rules: string[], by: string) {
  if (!rules.length) return;
  await sheets(`values/${encodeURIComponent(`'${RULES_TAB}'!A1`)}:append?valueInputOption=RAW`, "POST",
    { values: rules.map(r => [denverStamp(), r, by]) });
}

/* 🏬 Shop-closed days in the plan week (Mark 12/16): Thanksgiving (4th Thursday
 * of November), Christmas Day, New Year's Day — weekday indexes (Mon=0) + a line
 * for the prompt. Christmas Eve / New Year's Eve stay open. */
function shopClosedDays(ws: string): { idx: Set<number>; text: string } {
  const idx = new Set<number>(); const lines: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ws)) return { idx, text: "" };
  for (let i = 0; i < 5; i++) {
    const d = new Date(ws + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + i);
    const mo = d.getUTCMonth() + 1, da = d.getUTCDate();
    const label = mo === 12 && da === 25 ? "Christmas Day" : mo === 1 && da === 1 ? "New Year's Day"
      : mo === 11 && da >= 22 && da <= 28 && d.getUTCDay() === 4 ? "Thanksgiving" : "";
    if (label) { idx.add(i); lines.push(`${["Mon", "Tue", "Wed", "Thu", "Fri"][i]} ${mo}/${da} — ${label}`); }
  }
  return { idx, text: lines.join("\n") };
}

/* Approved time off for the plan week (Mark 10/23): the bridge's fn=timeoffrows
 * (status approved), keyed by first name. A whole day → that day index (Mon=0)
 * is cleared after the merge; a partial day (a Times value) is listed only. */
async function approvedTimeOff(plan: any): Promise<{ text: string; days: Record<string, Set<number>> }> {
  const ws = String(plan?.weekStart || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ws)) return { text: "", days: {} };
  const r = await fetch(BRIDGE + "?fn=timeoffrows&_=" + Date.now(), { redirect: "follow", signal: AbortSignal.timeout(30000) });
  const j = (await r.json()) as { rows?: { who: string; start: string; end: string; times: string; status: string }[] };
  const dayYmd: string[] = []; const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  for (let i = 0; i < 7; i++) { const d = new Date(ws + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + i); dayYmd.push(d.toISOString().slice(0, 10)); }
  const days: Record<string, Set<number>> = {}; const lines: string[] = [];
  for (const row of j.rows || []) {
    if (!/^approved/i.test(String(row.status || ""))) continue;
    const s = String(row.start || ""), e0 = String(row.end || ""), e = /^\d{4}-\d{2}-\d{2}$/.test(e0) ? e0 : s;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) continue;
    const idx = dayYmd.map((y, i) => (y >= s && y <= e ? i : -1)).filter(i => i >= 0);
    if (!idx.length) continue;
    const who = String(row.who || "").trim(), k = who.toLowerCase().split(/\s+/)[0];
    const times = String(row.times || "").trim();
    const label = idx.map(i => DOW[i] + " " + Number(dayYmd[i].slice(5, 7)) + "/" + Number(dayYmd[i].slice(8, 10))).join(", ");
    lines.push(`${who}: ${label} — ${times || "all day"}`);
    if (!times) { days[k] = days[k] || new Set(); idx.filter(i => i < 5).forEach(i => days[k].add(i)); }
  }
  return { text: lines.join("\n"), days };
}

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

  // current proposal — from the bridge ONLY, with retries. Never fall back to
  // the static snapshot on a write path: on 9/11 a slow bridge sent this job
  // to the Aug 10 snapshot, Claude applied Mark's notes to it, and the result
  // was SAVED over the live Sep 14–18 proposal (and a day of adjustments).
  let plan: any = null, planErr = "";
  for (let a = 0; a < 3 && !plan; a++) {
    try {
      const r = await fetch(BRIDGE + "?fn=proposal&_=" + Date.now(), { redirect: "follow", signal: AbortSignal.timeout(45000) });
      const j = await r.json();
      if (j.ok) plan = typeof j.plan === "string" ? JSON.parse(j.plan) : j.plan;
      else planErr = String(j.error || "bridge returned no plan");
    } catch (e: any) { planErr = String(e?.message || e); }
    if (!plan && a < 2) await new Promise(r => setTimeout(r, 3000));
  }
  if (!plan) return finish({ error: "Couldn't load the CURRENT proposal from the Google bridge (" + planErr.slice(0, 80) + ") — nothing was changed. Try again in a minute." }, 503);
  // a plan whose week is already over is stale by definition — refuse to edit it
  if (plan.weekStart && new Date(plan.weekStart + "T00:00:00-06:00").getTime() < Date.now() - 6 * 86400000) {
    return finish({ error: "The stored proposal is for " + (plan.week || plan.weekStart) + " — that week is over, so this would edit a stale plan. Restore or regenerate the current week first; nothing was changed." }, 409);
  }

  const rules = await readRules().catch(() => [] as string[]);
  const reports = await readWeekReports().catch(() => null);
  const plateHolds = await plateHoldText();
  const plateReady = await plateReadyText();
  const tuneQueue = await tuningQueueText();
  const rushList = await rushText();
  const deliveryCtx = await deliveryContextText(String(plan.weekStart || ""), BRIDGE);
  const fieldCtx = await fieldCalendarText(plan, BRIDGE);
  // approved time off for the plan week (Mark 10/23) — from the Time Off requests
  const timeOff = await approvedTimeOff(plan).catch(() => ({ text: "", days: {} as Record<string, Set<number>> }));
  // 🏬 shop closed (Mark 12/16): Thanksgiving, Christmas Day, New Year's Day — every
  // tech is off, cleared like approved time off (same rule as the bridge's shopClosed_)
  const closed = shopClosedDays(String(plan?.weekStart || ""));
  const offIdx = (name: unknown): Set<number> | undefined => {
    const own = timeOff.days[String(name || "").trim().toLowerCase().split(/\s+/)[0]];
    if (!closed.idx.size) return own;
    return new Set([...(own || []), ...closed.idx]);
  };
  const notesTxt = Object.entries(body.notes || {})
    .filter(([, v]) => String(v || "").trim())
    .map(([k, v]) => `${k}: ${String(v).trim()}`).join("\n");
  const globalTxt = String(body.global || "").trim();
  if (!notesTxt && !globalTxt) return finish({ error: "no notes to apply" }, 400);

  const tools = [{
    name: "revised_schedule",
    description: "Return ONLY the technicians you changed (each one complete), the bottleneck list if it changed, a change log and any standing rules to remember.",
    input_schema: { type: "object", properties: {
      // Walter 10/16: returning the COMPLETE plan (~75k chars, 17 techs) ran the model
      // out of output room on a big week — Mark's notes came back "malformed" twice.
      // Only the touched techs come back now; everything else is kept as it is.
      changed_techs: { type: "array", items: { type: "object" }, description: "Every technician you changed, each as the COMPLETE tech object exactly as in the input plan (name, hours, who, days = 5 arrays of [start,end,kind,title,note], and any other fields it had). Omit technicians you did not change — they are kept as they are." },
      cleared_techs: { type: "array", items: { type: "string" }, description: "Technicians whose WHOLE week is cleared because a note says they are out / on vacation / 'clear his week' / 'do not schedule her this week' — their names exactly as in the plan. Each must ALSO appear in changed_techs with days = five empty arrays." },
      bottlenecks: { type: "array", items: { type: "array", items: { type: "string" } }, description: "ONLY if you changed the bottlenecks: the complete new list of [title, body] pairs. Omit to keep the current list." },
      reportOverrides: { type: "array", items: { type: "string" }, description: "ONLY if you changed them: the complete new reportOverrides list. Omit to keep the current one." },
      changes: { type: "array", items: { type: "string" }, description: "Plain-English list of every adjustment made" },
      rules_extracted: { type: "array", items: { type: "string" }, description: "Standing rules to remember for ALL future weeks (only genuinely reusable rules, rephrased crisply; empty if none)" },
      questions: { type: "array", items: { type: "string" }, description: "Anything ambiguous that needs Brigham's clarification" },
    }, required: ["changed_techs", "changes", "rules_extracted"] },
  }];
  const sys = "You revise the weekly technician schedule for Brigham Larson Pianos (piano restoration shop). "
    + "You get the current proposal plan JSON, Brigham's per-technician notes, and the standing scheduling rules. "
    + "Return ONLY the technicians your changes touch (each one complete, same shape as in the plan); untouched technicians are kept exactly as they are. "
    + "Apply the notes faithfully: move/resize/replace blocks, keep the JSON shape EXACTLY (days = 5 arrays, Monday-Friday — 6 only for a "
    + "Saturday worker, see ALEX WORKS SATURDAYS — of [start,end,kind,title,note]; write times the way the plan already does, "
    + "24-hour like '14:00' (a bare 1:00-6:00 is read as afternoon); "
    + "kind must be an existing colors key). Keep every tech's hours realistic. "
    + "Update the 'who' summary line when a tech's pianos change. "
    + "Add/adjust bottlenecks entries when notes reveal blockers — every bottlenecks entry MUST be a two-element array [title, body] (never a plain string); per-piano reconciliation notes belong in reportOverrides, not bottlenecks. "
    + "Items titled '🏆 Sale notes — …' are added by the bridge when CAP or PRSB is scheduled (Mark 12/1): never write, rewrite or drop one yourself — only a manager's answer in Manager Clarification closes it. Items titled '🔧 Showroom service — …' (Mark 12/30) are service notes from the Showroom Tuning Check, added by the bridge the same way: never write, rewrite or drop one. When a note assigns one to a technician, add the block '<make> <serial> - Showroom repair' to that technician, before the piano's tuning, with the problem in its [CAL: …] segment. Distinguish one-off adjustments (apply them, "
    + "list in changes) from standing rules ('always', 'never', 'from now on', 'remember') which also go in "
    + "rules_extracted. Do not invent work that wasn't asked for — except what the standing self-serve rules below require "
    + "(a delivery's tuning and QC, field appointments that follow the tech's calendar, Alex's Saturday). "
    + "ONLY THE TECHNICIANS THE NOTES NAME (Mark 10/30 — enforced in code): change a technician only if a note is written "
    + "for them, a note names them, or there is a GLOBAL note. Never re-staff, re-pair or 'cover' a piano another note "
    + "emptied — if a lane is left without a tech, say so in a bottleneck and leave it to the manager. Any other change to an "
    + "unnamed technician is thrown away. TWO EXCEPTIONS (Mark 11/13, also enforced in code): the standing rules FIELD "
    + "APPOINTMENTS FOLLOW THE TECH'S OWN CALENDAR and DELIVERIES ARE SELF-SERVE apply on every run — return those technicians "
    + "(the field tech; Korban and the QC technician for a delivery) even when no note names them, changing nothing else in "
    + "their week. "
    + "ONE TECHNICIAN PER PHASE (Mark 10/30 — standing rule): a piano's phase (its CAP, its DHRT, its restringing…) has one "
    + "technician on it on any given day unless a manager's note puts two on it by name ('Hunter joins Avery on the 211935 "
    + "CAP'). Never double up techs on one phase on your own, and never add a second tech 'behind' the first. DIFFERENT "
    + "phases on the same piano may overlap — restringing and DHRT, keytops alongside other phases — that is fine and NEEDS "
    + "NO NOTE: another technician on a different phase of the same piano is never a reason to leave a tech unscheduled or to "
    + "ask (10/30: Lupita was left blank because Marcelo had the Schaeffer's key service — wrong). When a note moves a tech "
    + "onto a phase that already has one, the note's tech takes it and you say in changes that the other is now free — or "
    + "ask, if the note is unclear. ONE EXCEPTION to overlapping phases (Mark 11/13): no DHRT while the piano is physically in "
    + "the refinishing shop (card phase Refinishing) — hardware buffing and key work may still run alongside. "
    + "THE REPORT AS GIVEN (Mark 10/30): when a note asks you to re-read / re-check a technician's weekly report or rebuild "
    + "their week from it, use ONLY the text under TECH WEEKLY REPORTS as it stands now. The plan's own 'who' lines, block "
    + "notes and reportOverrides are the draft's EARLIER reasoning — never quote them as the report, and when they "
    + "disagree with the report text you are given, the report wins and you rewrite them. A piano line tagged DONE with "
    + "no 'continue' wording means that work is finished: take its blocks off and give the time per the notes, or leave it "
    + "open and ask. "
    // Walter 10/13: Garrett's "add this note to calendar event" text was reworded,
    // fused into a "NEW per Brigham's note" sentence the calendar filter drops, and
    // put on Wednesday only — the bridge passes [CAL: …] through verbatim.
    // Mark 10/26: the [CAL: …] segment is the technician's calendar text —
    // the piano work only, second person; reasoning stays outside it
    + "CALENDAR TITLES (Mark 10/30 — standing rule): when a Planner note (a technician box or GLOBAL) says to put words in the calendar TITLE ('add xyz to the "
    + "calendar title', 'as the exact title', 'in the title'), those words go into the block TITLE verbatim — not into a "
    + "[CAL: …] segment — as plain text after the piano and phase ('Wick 29908 - DHRT - May need to start with hammers…'), "
    + "never in brackets and never with a 'CAL:' prefix. Words a note put in a title STAY in that title on every later run "
    + "until a note says to remove or change them; 'don't put it in brackets' or 'no CAL:' means fix the formatting IN THE "
    + "TITLE, not move the words into the note (10/30: Garrett's title text was moved into the note body and so reached "
    + "neither the title nor the calendar). Never write '(see notes)' yourself: Approve adds it to any block whose event carries a description. "
    + "CALENDAR NOTES (Mark 10/26 — standing rule): a block note's [CAL: …] segment, at the very START of the note, is the "
    + "technician's calendar text; your reasoning for the managers goes after it, outside the brackets. (a) When a note asks "
    + "for words to appear on the calendar ('add this note to the calendar event', 'call out in calendar', 'add to calendar "
    + "descriptions', 'put on his events', and the like), copy those words EXACTLY as written — same wording, spelling, "
    + "capitalization and order; no paraphrase, no attribution, no added conditions — into the segment of EVERY block that "
    + "note covers (every day of that assignment, not just the first). (b) Otherwise, when you write or change a block, give it "
    + "a segment only for NEW information the technician does not already have (Mark 10/30): a manager's instruction from the "
    + "notes, a client's request about the piano, parts that arrived or are now holding the work, a problem someone else found. "
    + "NEVER restate the technician's own weekly report — what they did, what's left, their next steps, days to finish: they "
    + "wrote it. Never repeat facts already on the card (pitch such as 432 Hz, finish, model details). MOST BLOCKS GET NO "
    + "SEGMENT. When you touch a block whose existing segment breaks this, rewrite or remove the segment. Write it TO the "
    + "technician, second person / imperative: 'Next steps: finish the let-off', 'Waiting on #9 bridge pins', 'Bush the pedal "
    + "rod hole with felt' — never he/she/his/her/they or the technician's name. NEVER in the segment: anything about the "
    + "schedule (times, days, dates, end times, days off, field bookings, 'full shop day', open slots, who else covers what, "
    + "reassignments, pacing, deadlines — no 'Deadline: shoot to finish by…' line unless a manager's note asks for one (Mark 10/30 "
    + "retired the automatic deadline line)); anything private (health, "
    + "personal matters, comments on progress or performance, payment status, client contact details); client / owner names "
    + "(technicians work by make, model and serial — owner names are for Melissa, Brigham and Mark); anything written for the managers rather than the technician — why the block "
    + "is here, card or scope-note status ('That closes the card's \"CAP stays open - waiting for new whippens\" scope note, "
    + "so the CAP can actually finish' is for Mark, not Avery), twin-check / duplicate-serial notes ('also on the TWIN CHECK list "
    + "… distinguish by serial'), report echoes, queue ranks, 'continuing'; the make/serial or spot (the title and location carry them). Nothing piano-specific "
    + "to say → no segment. Separate several lines inside one segment with ' / '. Never put ']' inside the segment. "
    // Mark 10/29 (Melissa 102626terry10): Chickering 80147 got a "pre-delivery QC" the day
    // before it went to Barrus Pianos to have its QRS INSTALLED — the move was read as a delivery
    + "A TUNE OR QC ALREADY BOOKED SATISFIES THE DELIVERY OBLIGATION (Mark 11/6 — standing rule): before adding a pre-delivery "
    + "tuning or QC for a piano delivering in the plan week, look for that serial on the QC calendar, the tuning calendar and the "
    + "tech calendars from TODAY through the delivery date — not just the plan week. An event already there (any tech, any day "
    + "before the delivery) means the obligation is met: do not propose another; name who has it and when in the who-line. "
    + "A manager's note saying a QC or tune is already booked or done is the same instruction: remove the duplicate block. "
    + "PLATE STATUS AND THE WAITING ON CURTIS HARPER PHASE ARE ONE FACT (Mark 11/9): the card links them — plate At Curtis "
    + "Harper ⇔ phase Waiting on Curtis Harper, and a plate back from Curtis puts the phase at Restringing. Treat Waiting on "
    + "Curtis Harper as 'plate is out, hold restringing'; treat Restringing with Plate storage — AFTER as 'just back from Curtis' "
    + "(ready to restring — who takes it is in the PLATES BACK FROM CURTIS HARPER section). A mismatch between the two can only be a hand edit — flag it as a stale status, don't schedule on it. "
    + "OUTSIDE-SHOP TRIPS ARE NOT DELIVERIES (Mark 10/29 — standing rule): a moving-calendar trip that takes a piano TO an "
    + "outside shop or specialist — Barrus Pianos, David Hyde, Curtis Harper (plating), a QRS or player installer — is not a "
    + "delivery, even when the piano is sold: it gets NO pre-delivery tuning or QC before that trip. Outside work (QRS / "
    + "player installs above all) is checked AFTER the piano comes back: schedule its QC once the return is on the moving "
    + "calendar, before the trip to the customer. A Piano Log note like 'we are putting a QRS on' means the QRS is NOT on yet. "
    + "APPROVED TIME OFF (Mark 10/23): the APPROVED TIME OFF list below is binding — a technician's whole day off stays "
    + "empty whatever the notes or carried-forward lanes say, and a partial day gets no blocks in the stated hours. "
    + "TECHNICIAN OUT (Mark 10/23 — standing rule): when a note says a technician is out, on vacation, 'out all week', "
    + "'clear his/her week', or 'do not schedule him/her this week', that technician gets NO work that week: put the name in "
    + "cleared_techs AND return the tech in changed_techs with days = five empty arrays [[],[],[],[],[]], hours '' and "
    + "who = 'OUT this week — <the reason as given>'. Never leave a carried-forward lane on a tech who is out, and never "
    + "move their work onto another tech unless the note says who takes it. This applies in every later run too: a tech "
    + "already marked OUT stays empty until a note says they are back. "
    + "PLATES (the PLATE READY FOR RESTRINGING rule): a piano listed under PLATES NOT READY has its plate out and not yet refinished — never "
    + "schedule its Restringing (or any stringing) until the card says Plate storage — AFTER, Back in piano or In piano (Mark "
    + "11/13: a BEFORE plate bars restringing ONLY — CAP, PRSB, Lacquer Soundboard and key work go ahead); give that tech "
    + "other work instead and say so in changes. If a note asks for it anyway, keep the block and add a question. Approve "
    + "also holds such blocks. "
    + "KORBAN'S TUNING SLOTS (Mark 11/12 — replaces Walter 10/14): two slots a day, FIRST 8:00 (Fridays 8:45, after shop "
    + "tidying) and SECOND 9:30 (Fridays 10:15). FIRST = showroom tunings: Matthew's walkthrough tunings come in as Store Map "
    + "requests and are already on the calendar; then the TUNING QUEUE below in its order (⚡ ASAP first). SECOND = ONLY a "
    + "shopwork piano's 1st Tuning or 2nd Tuning — decided by the CARD PHASE only: a piano whose card phase is 1st Tuning or "
    + "2nd Tuning counts whatever its section (BLP-owned and consignment pianos after a refurb or rebuild too, Mark 11/13). "
    + "A Store Map service request, a QC or a showroom repair does NOT make a showroom piano shopwork and does not by itself "
    + "call for a tuning — if one is requested it is a showroom tuning (first slot). The delivery rule still holds: a piano that "
    + "delivers gets its tune-then-QC before load-out (DELIVERY TUNINGS below). If no shopwork tuning is due that day, "
    + "the second slot stays empty — unless a BUMPED pre-booked tuning needs a slot this week (BUMPED TUNINGS). "
    + "THURSDAY 9:30 and FRIDAY 10:15 are HELD for pianos that finish DHRT that week (their 1st Tuning): put NO block there and "
    + "no showroom piano; at Wednesday 6:00 PM the bridge fills a held slot still open by moving up the next booked showroom "
    + "request. Pre-booked tunings stay as they are — EXCEPT a showroom tuning booked into a 9:30 slot before 11/12: when a "
    + "shopwork piano is ready for its 1st or 2nd Tuning that week, the shopwork piano takes that 9:30 and the showroom tuning "
    + "is bumped per BUMPED TUNINGS (say where in changes). A manager's priority list outranks everything, the Thu/Fri "
    + "DHRT hold included. DELIVERY TUNINGS (Mark 11/12): a pre-delivery tuning takes Korban's 8:00 (Fri 8:45) on the day it "
    + "is needed and a showroom tuning already there is bumped per BUMPED TUNINGS (say where in changes); only when that 8:00 "
    + "holds another delivery tuning or a Brigham priority does the delivery take the 9:30 (Fri 10:15), held slots included. "
    + "ALEX WORKS SATURDAYS (Mark 11/13 — standing rule, replaces 'duplicate Friday to Saturday' in prose): his days are "
    + "Monday, Tuesday, Thursday, Friday and Saturday — NEVER Wednesday: his Wednesday (days[2]) is always empty, and work "
    + "that runs past Tuesday continues Thursday. His lane has a 6th day — days[5] = Saturday — which Approve writes to "
    + "his calendar: Friday's shop work copied over (same piano and phase, 8:00-4:00), minus Friday-only blocks (Friday Shop "
    + "Organization), around any field appointment on his own Saturday calendar. Say 'Mon/Tue/Thu/Fri/Sat' in his hours. No "
    + "other technician gets a 6th day unless their hours say they work Saturdays. "
    + "TUNE, THEN QC — ALWAYS (Mark 11/13): the old 'short QC, then tune, then final QC' sequence is retired. "
    + "DELIVERIES ARE MATCHED BY SERIAL ONLY (Brigham 9/8, reaffirmed Mark 11/13): a client name that matches a Piano Log owner "
    + "is a reason to ask for the serial, never a match to schedule on. "
    + "PRE-BOOKED TUNINGS ARE NEVER DELETED (Mark 11/13), except true duplicates; they move only under BUMPED TUNINGS, a "
    + "manager's priority list, a delivery tuning or the Wednesday 6 PM fill. "
    + "DELIVERY BLOCKS — TITLE, NO DATE NOTE (Mark 12/26 — standing rule, replaces the 11/13 'Delivery <weekday> <M/D>' "
    + "calendar note): a pre-delivery tuning or QC block is titled '<piano> - <M/D> Pre-Delivery Tuning' or '<piano> - <M/D> "
    + "Post Sale QC', where <M/D> is the DELIVERY date (e.g. 'Yamaha 3949471 - 12/29 Post Sale QC' on Monday for a "
    + "Tuesday 12/29 delivery); a piano going out on rental uses 'Rental' instead ('Baldwin 343593 - 12/29 Rental QC'). SHOP-WORK "
    + "PIANOS (Piano Log section Custom Shopwork — Mark 12/26): the only QC a shop-work piano gets is its QC & Assembly phase; it "
    + "never gets a 'Post Sale QC' or 'Pre-Delivery QC' block. Any QC it needs before it goes home (QC SIZING still decides "
    + "whether and how long) is titled '<piano> - QC & Assembly'; its tuning keeps the Pre-Delivery Tuning title. Keep the "
    + "make and serial — booked QCs and tunings are matched by the serial in the title. The block carries NO delivery-date "
    + "[CAL: …] note; only a check-up QC's prior QC date ([CAL: Final check-up QC only - fully QC'd 10/26]) or words a manager "
    + "asked for go in [CAL: …]. Never the client's name. Approve also rewrites these titles. "
    + "BUMPED TUNINGS (Mark 11/13 — standing rule): a tuning bumped by a manager's priority list, a shopwork 1st/2nd tuning, a "
    + "delivery tuning or a piano jumping the queue goes to an OPEN slot THIS week first — an open 8:00 (Fri 8:45), then an "
    + "empty 9:30 (never leave a slot empty while a pre-booked piano is unplaced) — and to next week only when this week is "
    + "full. Thursday 9:30 / Friday 10:15 stay held for DHRT finishers (the bridge fills them Wednesday 6 PM). Say where each "
    + "bumped tuning went in changes. "
    + "FIELD APPOINTMENTS FOLLOW THE TECH'S OWN CALENDAR (Mark 11/13 — standing rule, applies on every run whatever the notes "
    + "say): the FIELD TECH CALENDARS list below is the live source for every 'Field…' block. A plan field block whose "
    + "appointment is no longer on that tech's calendar at that time — gone, moved, or turned into a *CANCELLED* title or an "
    + "all-day CANCELLED note — is REMOVED and its hours go to that tech's own shop work that week (the same piano and phase as "
    + "their other blocks); a field appointment that moved goes to its new time; a NEW timed field appointment on their calendar "
    + "that the plan lacks is ADDED as 'Field tuning - <place> (<client>)' with the shop work trimmed around it. All-day events "
    + "are notes (availability, cancellations), never appointments. Say each change in changes. If a tech's calendar could not "
    + "be read, leave their field blocks alone. "
    + "FIELD APPOINTMENTS ARE NEVER MOVED OR DELETED BY A NOTE (Mark 12/4 — standing rule, also enforced in code): a field "
    + "tuning or other customer appointment is booked with a customer; only the tech's own calendar can move or cancel it. A "
    + "note that gives a tech a whole span ('Thursday 8:00 through Saturday is X', 'Monday 9-4', 'full day') means the shop "
    + "work fills that span AROUND the field appointments already in it — keep every field block at its booked time and trim "
    + "the shop work around it. Never drop a field block to make room for shop work. "
    + "DELIVERIES ARE SELF-SERVE (Mark 11/13 — standing rule; never ask whether a delivery needs a tuning): for EVERY event "
    + "marked [DELIVERY] on the MOVING CALENDAR list below (or a delivery named in a note) whose piano is identified by serial, "
    + "add what is missing without being asked — a tuning for that serial already on the BOOKED 03-In Store Tuning list or in "
    + "the plan covers the tuning, a QC for that serial already on the BOOKED 20-QC list or in the plan covers the QC: (1) Korban's "
    + "pre-delivery tuning per DELIVERY TUNINGS, on the workday BEFORE the delivery (the same day only when the delivery is that "
    + "afternoon and the day before is impossible), and (2) the QC on the QC technician's lane after it — the tuning must END "
    + "before the QC STARTS on the same day; a QC'd-within-a-month piano gets a short check-up QC (rule 8/10). Say both in "
    + "changes, including which showroom tuning moved where. Exceptions, from the standing rules: storage returns, moved-only "
    + "pianos, outside-shop trips (no tune or QC), QRS-only pianos (30-min QC only). A [DELIVERY] event with NO SERIAL → a "
    + "bottleneck asking for the serial (rule 9/8); never guess. Events marked [not a delivery] — pickups, a customer's piano "
    + "moved between homes, outside-shop trips, lid installs, notes like 'no moves in morning' — owe nothing and raise no question. "
    + "Queue pianos that don't fit are simply left out — they never carry to next "
    + "week; only card-phase tunings and Store Map request tunings overflow. "
    + "CHIP TUNINGS (Mark 11/12): Korban does NOT do chip tunings. The technician doing a piano's DHRT does its chip tuning "
    + "before beginning DHRT — no waiting days after restringing: make it the first block of that tech's DHRT on the piano, "
    + "typed tune, titled '<make> <serial> - Chip Tuning'. If no one is assigned to the DHRT yet, ask in questions who takes it "
    + "— never fall back to Korban. "
    + "A MANAGER'S TUNING PRIORITY LIST (Mark 10/19): when a note names pianos as Korban's top tuning priority (with or "
    + "without days/slots), those come first exactly as given — Brigham's priorities outrank everything, pre-booked tunings "
    + "included. Then re-place EVERY pre-booked piano the list displaced into the slots that remain this week, in their "
    + "original order, then overflow to next week; never drop a pre-booked piano and never leave a slot empty while a "
    + "pre-booked piano is unplaced. Say in changes which pre-booked tunings moved where — Approve moves the calendar events "
    + "to the plan's slots. Ask a question only when the list is ambiguous (two pianos for one slot, a serial on neither the "
    + "calendar nor a card). "
    + "KORBAN'S HARDWARE BUFFING QUEUE (Mark 10/19): keep the one 11:00-15:00 block per day (MONDAY 11:00-14:30, then a "
    + "'Vacuum maintenance: clean filters, empty buckets' block 14:30-15:00 every Monday that the plan schedules itself — "
    + "the standing calendar event was deleted 11/2; use that exact title), but do NOT write job lists or "
    + "priorities into its note — Approve fills the calendar event from the live buffing list (top two plate screws in "
    + "Curtis's order, top two visible hardware). The only thing the note may carry is a deadline when a restring depends "
    + "on hardware (the KORBAN PARTS DEADLINE rule), written as 'DEADLINE: <piano> hardware ready by <day time> - <tech> starts <phase>'. "
    + "You also get each technician's WEEKLY REPORT (their own account of this week, per piano: DONE / CONTINUE NEXT WEEK "
    + "(with days to finish) / NOT STARTED). When a note asks you to re-check a report or redo a tech's week from it, rebuild "
    + "that tech's days from the report: CONTINUE NEXT WEEK items first with their days-to-finish, then NOT STARTED items, "
    + "DONE items need no time; keep standing rules and fixed blocks. A tech with no report cannot be rebuilt — say so in questions.";
  const reportsTxt = reports
    ? `TECH WEEKLY REPORTS (filed under ${reports.label}):\n` + Object.entries(reports.byTech).map(([n, t]) => `${n}: ${t}`).join("\n") + "\n\n"
    : "TECH WEEKLY REPORTS: (none found on the year tab)\n\n";
  // Prompt caching (Mark 11/19): runs come in bursts (185 of 214 within an
  // hour of the previous one), so the instructions and the steady context are
  // marked for a 1-hour cache and only the notes + plan are new each time.
  // Same text, same order as before; it is just sent as two blocks.
  const ctxMsg = `STANDING RULES:\n${rules.map(r => "- " + r).join("\n") || "(none yet)"}\n\n`
    + reportsTxt
    + (rushList ? `🚀 RUSH FEE PIANOS (Mark 12/15 — standing rule): the client paid a rush fee. Each one's next phase goes FIRST for the technician who does that phase — right after any piano a manager's note names as top priority, ahead of every other queue piano — and Korban tunes it in his next open slot (either slot, held Thursday/Friday slots too). Oldest rush first. Never move a customer or field appointment for it:\n${rushList}\n\n` : "")
    + (tuneQueue ? `TUNING QUEUE (marked Needs tuning on the Showroom Tuning Check, not booked yet, in order):\n${tuneQueue}\n\n` : "")
    + deliveryCtx
    + fieldCtx
    + (plateReady ? (String(plan.weekStart || "") < RESTRINGER_UNTIL
      ? `PLATES BACK FROM CURTIS HARPER (Plate storage — AFTER) — each restring is LUPITA's next assignment, in this order, as soon as her current restring wraps — SCHEDULE IT, no note needed, and another tech on a different phase of that piano (keytops, DHRT, refinishing) is not a conflict; another restringer only if a note says so; phase already past Restringing → flag the stale plate status, don't schedule (Mark 10/30):\n${plateReady}\n\n`
      : `PLATES BACK FROM CURTIS HARPER (Plate storage — AFTER) — each piano is ready for RESTRINGING. There is no dedicated restringer (Mark 11/19, from the week of 11/30): schedule restringing like any other phase, with a technician who is free, in this order — SCHEDULE IT, no note needed, and another tech on a different phase of that piano (keytops, DHRT, refinishing) is not a conflict; phase already past Restringing → flag the stale plate status, don't schedule:\n${plateReady}\n\n`) : "")
    + (plateHolds ? `PLATES NOT READY (plate out, not yet refinished — do not schedule stringing):\n${plateHolds}\n\n` : "")
    + (closed.text ? `🏬 SHOP CLOSED (Mark 12/16 — standing rule): schedule NOTHING for ANY technician on these days:\n${closed.text}\n\n` : "")
    + (timeOff.text ? `APPROVED TIME OFF (from the Time Off requests — schedule NOTHING for that technician on a whole day off; on a partial day leave the stated hours empty):\n${timeOff.text}\n\n` : "");
  const userMsg = `MANAGER NOTES THIS WEEK — written by ${String(body.by || "Brigham").replace(/\s*\(.*$/, "")} (credit them to that person in changes, not to anyone else):\n${globalTxt ? "GLOBAL: " + globalTxt + "\n" : ""}${notesTxt}\n\n`
    + `CURRENT PLAN JSON:\n${JSON.stringify(plan)}`;

  const ai = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 32000,
      system: [{ type: "text", text: sys, cache_control: { type: "ephemeral", ttl: "1h" } }], tools,
      tool_choice: { type: "tool", name: "revised_schedule" },
      messages: [{ role: "user", content: [
        { type: "text", text: ctxMsg, cache_control: { type: "ephemeral", ttl: "1h" } },
        { type: "text", text: userMsg }] }] }),
  });
  const aj = await ai.json();
  // token counts for this run (cache reads vs writes vs fresh) — Netlify log + result blob
  const usage = aj.usage ? { input: aj.usage.input_tokens, cacheRead: aj.usage.cache_read_input_tokens || 0,
    cacheWrite: aj.usage.cache_creation_input_tokens || 0, output: aj.usage.output_tokens } : null;
  console.log("schedule-adjust usage", JSON.stringify(usage));
  const tu = (aj.content || []).find((c: any) => c.type === "tool_use");
  if (!tu) return finish({ error: "AI revision failed: " + (aj.error?.message || "no output") }, 502);
  const out = tu.input;
  // merge the returned techs into the current plan (by name, case-insensitive);
  // a full `plan` from the model is still accepted as before
  if (!out.plan && Array.isArray(out.changed_techs)) {
    const merged = JSON.parse(JSON.stringify(plan));
    merged.techs = Array.isArray(merged.techs) ? merged.techs : [];
    const key = (n: unknown) => String(n || "").trim().toLowerCase();
    const first = (n: unknown) => key(n).split(/\s+/)[0];
    // only techs the notes name may change (Mark 10/30) — see allowedTechs
    const allowed = allowedTechs(plan, body.notes || {}, globalTxt);
    const ignored: string[] = [];
    // …except the two standing self-serve rules (Mark 11/13), which must work without a note:
    // a field block that follows the tech's own calendar, and a delivery's tune / QC block
    const isFieldB = (b: any) => /^\s*field\b|\bfield\s*:/i.test(String((b && b[3]) || ""));
    const fieldSig = (t: any) => (Array.isArray(t?.days) ? t.days : []).flatMap((d: any[], di: number) =>
      (d || []).filter(isFieldB).map((b: any[]) => `${di}|${b[0]}|${b[1]}|${b[3]}`)).sort().join("~");
    const delivSerials = [...deliveryCtx.matchAll(/\[DELIVERY\][^\n]*\n\s*pianos named: ([^\n]+)/g)]
      .flatMap(m => [...m[1].matchAll(/#([A-Za-z0-9-]{3,})/g)].map(x => x[1].toLowerCase()));
    const titlesOf = (t: any) => (Array.isArray(t?.days) ? t.days : []).flat().map((b: any[]) => String((b && b[3]) || "").toLowerCase());
    const selfServe = (oldT: any, newT: any): string => {
      if (oldT && fieldSig(oldT) !== fieldSig(newT)) return "field appointments re-checked against their calendar";
      const before = titlesOf(oldT), after = titlesOf(newT);
      const added = delivSerials.find(sn => after.some(x => x.includes(sn)) && !before.some(x => x.includes(sn)));
      return added ? `pre-delivery tune / QC for #${added}` : "";
    };
    for (const t of out.changed_techs) {
      if (!t || typeof t !== "object" || !t.name) continue;
      // "Myrrhanda Lamping" from the model is the plan's "Myrrhanda" — exact name first, then first name
      let i = merged.techs.findIndex((x: any) => key(x.name) === key(t.name));
      if (i < 0) i = merged.techs.findIndex((x: any) => first(x.name) === first(t.name));
      const planName = i >= 0 ? key(merged.techs[i].name) : key(t.name);
      if (allowed && !allowed.has(planName)) {
        const why = selfServe(i >= 0 ? merged.techs[i] : null, t);
        if (!why) { ignored.push(i >= 0 ? merged.techs[i].name : String(t.name)); continue; }
        (out.changes = Array.isArray(out.changes) ? out.changes : []).push(`${i >= 0 ? merged.techs[i].name : t.name}: changed without a note — ${why} (standing rule).`);
      }
      if (i >= 0) merged.techs[i] = { ...merged.techs[i], ...t, name: merged.techs[i].name }; else merged.techs.push(t);
    }
    if (Array.isArray(out.bottlenecks)) {
      // 🏆 sale-note items (Mark 12/1) close only when a manager ANSWERS them in
      // 🛎 Manager Clarification — the bridge reads "left the plan" as answered,
      // so a revision that rewrites the list never drops one
      const sale = (b: any) => Array.isArray(b) && /^(🏆 Sale notes|🔧 Showroom service) \u2014 /.test(String(b[0] || ""));
      const outTitles = new Set(out.bottlenecks.map((b: any) => String(Array.isArray(b) ? b[0] : b)));
      const keep = (Array.isArray(plan.bottlenecks) ? plan.bottlenecks : []).filter((b: any) => sale(b) && !outTitles.has(String(b[0])));
      merged.bottlenecks = [...out.bottlenecks, ...keep];
    }
    if (Array.isArray(out.reportOverrides)) merged.reportOverrides = out.reportOverrides;
    // TECH OUT (Mark 10/23): the model's "removed Ricardo entirely" never
    // reached the plan — it narrated the removal in `changes` but returned
    // no empty tech, so the merge kept his old days. Clear every tech named
    // in cleared_techs, and any tech the change log says is out / cleared /
    // removed, and say so in the change log.
    const blocksOf = (t: any) => (Array.isArray(t.days) ? t.days : []).reduce((n: number, d: any) => n + (Array.isArray(d) ? d.length : 0), 0);
    const clearTech = (t: any, why: string) => {
      const had = blocksOf(t);
      t.days = [[], [], [], [], []]; t.hours = "";
      if (!/^\s*out\b/i.test(String(t.who || ""))) t.who = "OUT this week — " + why;
      return had;
    };
    // 'removed' needs him/her/them (Mark 12/18): "Hailun 87179 … is complete and removed from the schedule"
    // on Jacob's line read as Jacob being out and emptied his whole week
    const OUT_RE = /\b(out all week|out this week|on vacation|cleared (?:his|her|their) week|clear(?:ed)? (?:the )?week|removed (?:him|her|them) (?:entirely|from (?:his|her|their) schedule|from the schedule)|no work (?:is )?scheduled|not scheduled this week|do not schedule)\b/i;
    const changes: string[] = Array.isArray(out.changes) ? out.changes.map((c: any) => String(c)) : [];
    const named = new Set((Array.isArray(out.cleared_techs) ? out.cleared_techs : []).map(key));
    for (const t of merged.techs) {
      const k = key(t.name), f = first(t.name);
      if (allowed && !allowed.has(k)) continue;   // an unnamed tech is never cleared either
      const listed = named.has(k) || [...named].some((n) => n.split(/\s+/)[0] === f);
      const narrated = changes.some((c) => OUT_RE.test(c) && new RegExp("\\b" + f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(c));
      if (!listed && !narrated) continue;
      const had = clearTech(t, listed ? "per the note" : "per the note (the change log said so)");
      if (had) changes.push(`${t.name}: cleared ${had} remaining block${had === 1 ? "" : "s"} — the week is empty (technician out).`);
    }
    // approved whole days off are binding (Mark 10/23): empty them whatever the model did
    for (const t of merged.techs) {
      const offDays = offIdx(t.name);
      if (!offDays || !Array.isArray(t.days)) continue;
      let cleared = 0;
      for (const di of offDays) { if (Array.isArray(t.days[di]) && t.days[di].length) { cleared += t.days[di].length; t.days[di] = []; } }
      if (cleared) changes.push(`${t.name}: cleared ${cleared} block${cleared === 1 ? "" : "s"} on approved time off (${[...offDays].sort().map(d => ["Mon", "Tue", "Wed", "Thu", "Fri"][d]).join(", ")}).`);
    }
    for (const n of ignored) changes.push(`⚠ Ignored the model's change to ${n} — no note named ${n.split(/\s+/)[0]}. Write a note for them if you want their week changed.`);
    // Monday–Friday, plus Saturday (days[5]) only for a Saturday worker — Alex (Mark 11/13: "Alex works
    // Monday, Tuesday, Thursday, Friday, Saturday"). Approve writes every day in the plan, so a Saturday
    // anyone else grew is dropped, and Friday-only blocks never ride along into a Saturday.
    const worksSat = (t: any) => /^alex\b/i.test(String(t.name || "")) || /\bsat(urday)?\b/i.test(String(t.hours || ""));
    for (const t of merged.techs) {
      if (!Array.isArray(t.days)) continue;
      const keep = worksSat(t) ? 6 : 5;
      if (t.days.length > keep) {
        const extra = t.days.slice(keep).reduce((n: number, d: any) => n + (Array.isArray(d) ? d.length : 0), 0);
        t.days = t.days.slice(0, keep);
        if (extra) changes.push(`${t.name}: dropped ${extra} block${extra === 1 ? "" : "s"} past ${keep === 6 ? "Saturday" : "Friday"} — ${t.name.split(/\s+/)[0]} doesn't work ${keep === 6 ? "Sundays" : "Saturdays"}.`);
      }
      if (keep === 6 && Array.isArray(t.days[5])) {
        const before = t.days[5].length;
        t.days[5] = t.days[5].filter((b: any) => !/shop organization/i.test(String((b && b[3]) || "")));
        if (t.days[5].length < before) changes.push(`${t.name}: Saturday — left out Friday Shop Organization (a Friday-only block).`);
      }
      // Alex never works Wednesdays (Mark 11/13, 12/4 — the plan gave him one anyway)
      if (/^alex\b/i.test(String(t.name || "")) && Array.isArray(t.days[2]) && t.days[2].length) {
        changes.push(`${t.name}: Wednesday cleared (${t.days[2].length} block${t.days[2].length === 1 ? "" : "s"}) — Alex never works Wednesdays.`);
        t.days[2] = [];
      }
    }
    // a field block must match an appointment on that tech's own calendar THAT DAY (Mark 11/13: Alex's
    // Saturday came back with Friday's Spanish Fork tuning copied in — his Saturday calendar was empty).
    // The client / place in the block is looked for in that day's lines of FIELD TECH CALENDARS; no match
    // → the block becomes the tech's main shop work for those hours. A calendar that couldn't be read is
    // left alone.
    const fieldDays: Record<string, Record<number, string>> = {};
    {
      let who = "";
      const DOW: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5 };
      for (const line of fieldCtx.split("\n")) {
        const h = /^([A-Za-z][A-Za-z .'-]*):\s*(\(calendar could not be read.*)?$/.exec(line);
        if (h) { who = h[2] ? "" : h[1].trim().toLowerCase(); if (who) fieldDays[who] = fieldDays[who] || {}; continue; }
        const m = /^\s+(Mon|Tue|Wed|Thu|Fri|Sat),/.exec(line);
        if (who && m && !/ALL-DAY NOTE/.test(line)) fieldDays[who][DOW[m[1]]] = (fieldDays[who][DOW[m[1]]] || "") + " " + line.toLowerCase();
      }
    }
    for (const t of merged.techs) {
      const cal = fieldDays[first(t.name)];
      if (!cal || !Array.isArray(t.days)) continue;
      const tally: Record<string, any[]> = {};
      t.days.flat().forEach((b: any[]) => { if (Array.isArray(b) && !isFieldB(b) && b[2] !== "misc" && b[2] !== "tune") (tally[b[3]] = tally[b[3]] || []).push(b); });
      const main = Object.values(tally).sort((x, y) => y.length - x.length)[0];
      t.days = t.days.map((d: any[], di: number) => !Array.isArray(d) ? d : d.flatMap((b: any[]) => {
        if (!isFieldB(b)) return [b];
        // place + client words ("Spanish Fork (Tom Lee)" → spanish, fork); 4+ letters so "lee" / "tom" can't match by accident
        const words = String(b[3]).replace(/^\s*field[^-:]*[-:]\s*/i, "")
          .toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 4);
        const dayTxt = cal[di] || "";
        if (!words.length || words.some(w => dayTxt.includes(w))) return [b];
        changes.push(`${t.name}: ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][di]} ${b[0]}-${b[1]} "${b[3]}" isn't on their calendar that day — ${main ? "gave the time to " + main[0][3] : "removed"}.`);
        return main ? [[b[0], b[1], main[0][2], main[0][3], ""]] : [];
      }));
    }
    // a field (customer) appointment is never moved or deleted by a note (Mark 12/4: "Thursday 8:00
    // through Saturday is Steinway 289994" came back with Alex's Thursday 2:00-4:00 Draper tuning gone).
    // Any field block the plan had before this run that the model dropped or moved is put back at its
    // old time — unless that tech's calendar no longer has it that day (the rule above decides those),
    // the tech is out, or the day is approved time off / a day they never work. Shop work is trimmed
    // around it just below.
    const fieldWords = (b: any[]) => String(b[3]).replace(/^\s*field[^-:]*[-:]\s*/i, "")
      .toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 4);
    for (const t of merged.techs) {
      if (!Array.isArray(t.days) || /^\s*out\b/i.test(String(t.who || ""))) continue;
      const oldT = (Array.isArray(plan.techs) ? plan.techs : []).find((x: any) => key(x.name) === key(t.name));
      if (!oldT || !Array.isArray(oldT.days)) continue;
      const cal = fieldDays[first(t.name)];
      const offDays = offIdx(t.name);
      oldT.days.forEach((d: any[], di: number) => {
        if (!Array.isArray(d) || di >= t.days.length) return;
        if (offDays && [...offDays].includes(di)) return;
        if (di === 2 && /^alex\b/i.test(String(t.name || ""))) return;
        for (const b of d) {
          if (!isFieldB(b)) continue;
          const day = Array.isArray(t.days[di]) ? t.days[di] : (t.days[di] = []);
          if (day.some((x: any[]) => isFieldB(x) && x[0] === b[0] && x[1] === b[1])) continue;   // still there
          const words = fieldWords(b);
          // still booked = a line of their calendar that day names the place / client AND starts at the
          // block's time ("thu, 12/10, 2:00 pm–4:00 pm: …"); a calendar that couldn't be read keeps it
          const m = /^(\d{1,2}):(\d{2})/.exec(String(b[0] || ""));
          const h24 = m ? (+m[1] >= 1 && +m[1] <= 6 ? +m[1] + 12 : +m[1]) : -1;
          const at = m ? `${h24 % 12 || 12}:${m[2]} ${h24 >= 12 ? "pm" : "am"}` : "";
          const lines = (cal && cal[di] || "").replace(/[  ]/g, " ").split(/\s(?=(?:mon|tue|wed|thu|fri|sat), )/);
          if (cal && !lines.some(l => words.some(w => l.includes(w)) && (!at || l.includes(", " + at)))) continue;
          // a moved copy of it (same place / client, other time) gives way to the booked time
          const moved = day.findIndex((x: any[]) => isFieldB(x) && words.length && fieldWords(x).some(w => words.includes(w)));
          if (moved >= 0) day.splice(moved, 1);
          day.push([...b]);
          changes.push(`${t.name}: ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][di]} ${b[0]}-${b[1]} "${b[3]}" put back — field appointments are never moved or deleted by a note.`);
        }
      });
    }
    // …and a booked customer appointment on the tech's own calendar that the plan lacks is ADDED (Mark 12/4:
    // Alex's Thu 2:00-4:00 Draper tuning was already missing, so nothing above could restore it). Booked
    // appointments look like "Draper ($15 travel): SC/CRM/QB: Ann Werner" — place, office codes, client.
    // Only ones starting inside the shop day (before 4:00 PM) on a day the tech works.
    {
      let who = "";
      const DOW: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5 };
      const to24 = (h: string, m: string, ap: string) => `${(+h % 12) + (/p/i.test(ap) ? 12 : 0)}:${m}`;
      for (const raw of fieldCtx.split("\n")) {
        const line = raw.replace(/[  ]/g, " ");
        const h = /^([A-Za-z][A-Za-z .'-]*):\s*(\(calendar could not be read.*)?$/.exec(line);
        if (h) { who = h[2] ? "" : h[1].trim().toLowerCase(); continue; }
        const m = /^\s+(Mon|Tue|Wed|Thu|Fri|Sat), [\d/]+, (\d{1,2}):(\d{2}) (AM|PM)–(\d{1,2}):(\d{2}) (AM|PM): (.+)$/.exec(line);
        if (!who || !m) continue;
        const appt = /^([^:]+?)\s*:\s*[A-Z]{2,4}(?:\/[A-Z]{2,4})+\s*:\s*(.+)$/.exec(m[8].trim());
        if (!appt || /cancel/i.test(m[8])) continue;
        const t = merged.techs.find((x: any) => first(x.name) === who);
        if (!t || !Array.isArray(t.days) || /^\s*out\b/i.test(String(t.who || ""))) continue;
        const di = DOW[m[1]];
        if (di >= t.days.length || (di === 5 && t.days.length < 6)) continue;
        if (di === 2 && /^alex\b/i.test(String(t.name || ""))) continue;
        const offDays = offIdx(t.name);
        if (offDays && [...offDays].includes(di)) continue;
        const start = to24(m[2], m[3], m[4]), end = to24(m[5], m[6], m[7]);
        const startH = +start.split(":")[0];   // 24-hour already ("mins" below reads 1:00-6:00 as afternoon)
        if (startH >= 16 || startH < 7) continue;
        const place = appt[1].replace(/\s*\([^)]*\)/g, "").trim(), client = appt[2].trim();
        const block = [start, end, "tune", `Field tuning - ${place} (${client})`, ""];
        const words = fieldWords(block);
        const day = Array.isArray(t.days[di]) ? t.days[di] : (t.days[di] = []);
        if (day.some((x: any[]) => isFieldB(x) && (fieldWords(x).some(w => words.includes(w)) || x[0] === start))) continue;
        day.push(block);
        changes.push(`${t.name}: ${m[1]} ${start}-${end} "${block[3]}" added — it is booked on their calendar.`);
      }
    }
    // shop work never sits on top of a field appointment (Mark 11/13: Alex's Thursday DHRT came back
    // 8:00-4:00 over his 2:00-4:00 Orem tuning, and Approve would have put it on his calendar)
    // shop clock, like the bridge's shopClock_: a bare 1:00-6:00 is afternoon
    const mins = (h: unknown) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(h || "")); if (!m) return NaN;
      const hr = +m[1] >= 1 && +m[1] <= 6 ? +m[1] + 12 : +m[1]; return hr * 60 + +m[2]; };
    const hhmm = (n: number) => `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
    for (const t of merged.techs) {
      if (!Array.isArray(t.days)) continue;
      let trimmed = 0;
      t.days = t.days.map((d: any[]) => {
        if (!Array.isArray(d)) return d;
        const fields = d.filter(isFieldB).map((b: any[]) => [mins(b[0]), mins(b[1])]).filter(([x, y]) => x < y);
        if (!fields.length) return d;
        const outD: any[] = [];
        for (const b of d) {
          if (isFieldB(b) || !Array.isArray(b)) { outD.push(b); continue; }
          let pieces = [[mins(b[0]), mins(b[1])]];
          for (const [fs, fe] of fields) pieces = pieces.flatMap(([ps, pe]) =>
            pe <= fs || ps >= fe ? [[ps, pe]] : [[ps, fs], [fe, pe]].filter(([x, y]) => y - x >= 15));
          if (pieces.length !== 1 || pieces[0][0] !== mins(b[0]) || pieces[0][1] !== mins(b[1])) trimmed++;
          for (const [ps, pe] of pieces) if (!isNaN(ps) && pe > ps) outD.push([hhmm(ps), hhmm(pe), ...b.slice(2)]);
        }
        return outD.sort((x: any[], y: any[]) => mins(x[0]) - mins(y[0]));
      });
      if (trimmed) changes.push(`${t.name}: trimmed shop work around field appointments (${trimmed} block${trimmed === 1 ? "" : "s"}).`);
    }
    // one tech per phase (Mark 10/30): report any piano + phase two techs share on a day — not fixed here, flagged
    const shared = doubleStaffed(merged);
    if (shared.length) {
      changes.push(`⚠ Two technicians on one phase: ${shared.join("; ")} — one tech per phase unless a note pairs them.`);
      const bn = Array.isArray(merged.bottlenecks) ? merged.bottlenecks : (merged.bottlenecks = []);
      const title = "TWO TECHS ON ONE PHASE (rule 10/30)";
      const body = "One technician per phase of a piano on a day unless a manager's note pairs them by name (different phases may overlap). Doubled now: " + shared.join("; ") + ". Say who keeps each one, or confirm the pairing.";
      const j = bn.findIndex((b: any) => Array.isArray(b) && /^TWO TECHS ON ONE (PIANO|PHASE)/.test(String(b[0])));
      if (j >= 0) bn[j] = [title, body]; else bn.push([title, body]);
    }
    out.changes = changes;
    out.plan = merged;
  }
  // The model sometimes returns `plan` as a JSON STRING instead of an object
  // (9/18: Mark's second notes pass). JSON.stringify of that string double-
  // encoded the plan, the bridge accepted the valid string literal, and every
  // reader then failed to parse the broken text inside — the Planner showed
  // the Aug 10 snapshot. Normalize + validate here; never save a plan that is
  // not an object with technicians.
  if (typeof out.plan === "string") { try { out.plan = JSON.parse(out.plan); } catch { out.plan = null; } }
  const okPlan = out.plan && typeof out.plan === "object" && !Array.isArray(out.plan)
    && Array.isArray(out.plan.techs) && out.plan.techs.length
    && out.plan.techs.every((t: any) => t && typeof t === "object" && t.name && (t.days == null || Array.isArray(t.days)));
  if (!okPlan) {
    await logAdjustment({ by: String(body.by || "Brigham"), kind: "schedule notes",
      input: (globalTxt ? "GLOBAL: " + globalTxt + "\n" : "") + notesTxt,
      outcome: "AI returned a malformed plan (not an object with technicians) — NOTHING was saved; the previous proposal stands. Re-apply the notes." + (aj.stop_reason ? " [stop_reason: " + aj.stop_reason + "]" : ""),
      rules: [], questions: [], saved: false, saveErr: "malformed plan from the model" });
    return finish({ error: "The AI revision came back malformed, so nothing was saved — the current proposal is untouched. Tap Apply adjustments once more." }, 502);
  }
  out.plan.bottlenecks = normalizeBottlenecks(out.plan.bottlenecks);   // [title, body] pairs only (9/25)
  {  // 🏆 sale-note items stay until a manager answers them (Mark 12/1) — see the merge above
    const have = new Set((out.plan.bottlenecks || []).map((b: any) => String(b[0])));
    for (const b of (Array.isArray(plan.bottlenecks) ? plan.bottlenecks : []))
      if (Array.isArray(b) && /^(🏆 Sale notes|🔧 Showroom service) \u2014 /.test(String(b[0] || "")) && !have.has(String(b[0]))) out.plan.bottlenecks.push(b);
  }
  if (!out.plan.weekStart && plan.weekStart) out.plan.weekStart = plan.weekStart;
  if (!out.plan.week && plan.week) out.plan.week = plan.week;

  /* Never persist a plan we have not looked at (Walter 9/18). On 9/18 this
   * saved a revision with week:"", weekStart:"" and zero techs — the store was
   * emptied and the Planner fell back to the static August snapshot on every
   * load. A truncated or malformed tool result is a normal failure mode
   * (max_tokens against a full week), so it is checked rather than trusted.
   * The stop_reason tells us specifically when the model ran out of room. */
  const revised = out?.plan;
  const techCount = Array.isArray(revised?.techs) ? revised.techs.length : 0;
  const bad: string[] = [];
  if (!revised) bad.push("no plan returned");
  if (!String(revised?.weekStart || "").trim()) bad.push("no weekStart");
  if (!String(revised?.week || "").trim()) bad.push("no week");
  if (!techCount) bad.push("no technicians");
  if (bad.length) {
    const truncated = aj.stop_reason === "max_tokens";
    const why = bad.join(", ") + (truncated ? " (the model hit max_tokens — the plan came back truncated)" : "");
    await logAdjustment({ by: String(body.by || "Brigham"), kind: "schedule notes",
      input: (globalTxt ? "GLOBAL: " + globalTxt + "\n" : "") + notesTxt,
      outcome: "REFUSED — revision discarded: " + why, rules: [], questions: [],
      saved: false, saveErr: why });
    return finish({ error: "The revision came back incomplete (" + why
      + "), so nothing was saved and your existing plan is untouched. Try again, "
      + "or split your notes into smaller batches.", saved: false, discarded: true }, 502);
  }

  // persist: rules to the sheet, revised plan to the bridge
  await appendRules(out.rules_extracted || [], String(body.by || "Brigham"));
  let saved = false, saveErr = "";
  try {
    const sv = await fetch(BRIDGE, { method: "POST", redirect: "follow",
      headers: { "content-type": "text/plain;charset=utf-8" },
      // aiRevised flags the CONTENT as model-written while the name stays the
      // human who asked for it — they clicked apply, so this legitimately
      // overwrites their own plan and must not trip the bot guard. Without the
      // flag the history reads as if Mark typed the whole week himself.
      body: JSON.stringify({ pin: APP_KEY, key: APP_KEY, action: "saveproposal",
        week: out.plan.week, weekStart: out.plan.weekStart, plan: JSON.stringify(out.plan),
        aiRevised: true, aiModel: MODEL,
        user: { name: String(body.by || "Brigham") + " (Planner notes)" } }) });
    const sj = await sv.json();
    saved = !!sj.ok; saveErr = sj.error || "";
  } catch (e: any) { saveErr = String(e.message || e); }

  await logAdjustment({ by: String(body.by || "Brigham"), kind: "schedule notes",
    input: (globalTxt ? "GLOBAL: " + globalTxt + "\n" : "") + notesTxt,
    outcome: (out.changes || []).join("\n"), rules: out.rules_extracted || [],
    questions: out.questions || [], saved, saveErr });

  return finish({ ok: true, saved, saveErr, week: out.plan.week,
    changes: out.changes || [], rules_saved: out.rules_extracted || [],
    questions: out.questions || [], plan: out.plan, usage });
};
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "POST, OPTIONS" };
function json(o: unknown, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });
}
