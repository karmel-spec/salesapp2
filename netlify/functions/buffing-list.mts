/**
 * Store Map — KORBAN'S BUFFING LIST (Walter 10/7). One list for the two kinds
 * of hardware Korban buffs, so he no longer works from two spreadsheets:
 *
 *   PLATE SCREWS — the plates on Curtis Harper's work-orders sheet ("Requested"
 *     tab, Plates section) whose column N "Plate hardware complete (Korban)" is
 *     unchecked, in Curtis's priority order (column B).
 *   VISIBLE HARDWARE — every active piano past CAP (PRSB - Downbearing through
 *     Refinishing): CAP hands the visible hardware to Korban's queue. Furthest
 *     along first, since QC & Assembly is where it has to be back. A piano
 *     leaves the list when it is marked "Prepped for shipping" (sets the
 *     card's electroplating task to Submitted — one step, Walter 10/7),
 *     "Buffed" (No electroplating) or "Already done" (the one-time cleanup),
 *     or once the card's electroplating task already shows Submitted/Received.
 *
 *   GET  ?key=…  → {ok, today, plates:[…], hardware:[…]}
 *   POST {key, op, on, serial, by, auth?, …}
 *     op 'screws'  {curtisRow, pianoText, mapRow?, prevHw?} → ticks/unticks
 *                  column N on Curtis's sheet, sets the card's plate hardware
 *                  status to Buffed (or back to prevHw), records the tap
 *     op 'prepped' → the card's electroplating task step 1 "Submitted"
 *     op 'buffed' | 'done' → buffing-list task "Buffed" / "Already done"
 *     op 'addhw'   {serial, note, top?, remove?} → pins a piano's visible
 *                  hardware to the top with a note (Mark 12/3)
 *   Every tap can be undone with on:false. Taps from today come back in GET
 *   with done set, so the page can offer undo for the rest of the day.
 *
 * Plates STAY until Korban marks them (Mark 11/13): every plate the list has
 * shown is remembered (Netlify Blobs "buffing-list" / "plates"). When its row
 * leaves Curtis's sheet without column N ticked, it stays on the list —
 * offSheet, "no longer on Curtis's sheet" — until Korban taps Screws done
 * (op 'screws' with offSheet: the Task Status tap + card, no sheet tick).
 * Column N ticked on Curtis's sheet still takes a plate off, as before.
 *
 * Writes go through the existing paths: piano-tasks (Task Status tab of the
 * Piano Log) and the durable relay (plate hardware status), so the card shows
 * exactly what the page did.
 */
import * as crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("buffing-list");

const CURTIS_ID = "1DxvDQ9WlhxXfiZaKGpdJLOOPNMBfVA9PsHGuLe55pmc";
const PIANO_LOG_ID = "1ZunbPKygpQlcXfTyPowDHdUE9spJ3uV1XA4iX1eoKRc";
const DATA_URL = "https://blpstoremap.netlify.app/.netlify/functions/data";
const TASKS_URL = "https://blpsalesapp.netlify.app/.netlify/functions/piano-tasks";
const RELAY_URL = "https://blpsalesapp.netlify.app/.netlify/functions/pianolog-write";
const ALLOW = ["https://blpstoremap.netlify.app", "http://localhost:8641", "https://blpshop.netlify.app"];

export const PLATING_TASK = "pedals/cabinetry hardware electroplating and polishing";
export const HW_TASK = "visible hardware (buffing list)";
// 🚀 rush fee (Mark 12/15): the card's RUSH FEE cell ("yyyy-MM-dd by <name>"). A rush piano
// goes right after the ⭐ hand pins, oldest rush first, until it is delivered.
const rushAt = (p: any): string => (p && String(p.rush || "").trim() && p.active !== false
  && !/^delivered$/i.test(String(p.phase || "").trim())) ? String(p.rush).trim().slice(0, 10) : "";
export const SCREW_TASK = "plate screws (buffing list)";
const PHASES = ["New Arrival - Admin", "Assessment", "CAP", "PRSB - Downbearing",
  "PRSB - Notching and Pins", "Lacquer Soundboard", "Restringing", "Chip Tuning", "DHRT",
  "1st Tuning", "Refinishing", "QC & Assembly", "2nd Tuning", "Exit Prep - Admin"];
const RETIRED: Record<string, string> = {
  "PRSBa - Pre-Plate": "PRSB - Downbearing", "PRSBb - Plate In": "PRSB - Notching and Pins" };
// QC & Assembly too (Mark 11/6): Steinway 189150 reached QC & Assembly with its
// brass hardware still unbuffed and unshipped, and fell off the queue. A piano
// now stays until its hardware is marked; Exit Prep is the hard stop (by then
// the hardware is back on — the three Exit Prep pianos had no marks at all).
const FIRST = PHASES.indexOf("PRSB - Downbearing"), LAST = PHASES.indexOf("QC & Assembly");

// the refurb work phases: one "Refurb Checklist" for grands, four for uprights
// (same names as the Store Map's REFURB_UPRIGHT_PHASES)
const REFURB_PHASES = new Set(["Refurb Checklist", "Cabinetry Cleaning and Prep",
  "Action Problems and Hammer Prep", "Action Lubrication and Alignment", "Regulation"]);

let tokenCache: { token: string; exp: number } | null = null;
async function googleToken(): Promise<string> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
  const key = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!email || !key) throw new Error("Google service account env not set");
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
      assertion: `${header}.${claims}.${signature}` }),
  });
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status})`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: j.access_token, exp: now + j.expires_in };
  return j.access_token;
}
async function sheets(id: string, path: string, init?: RequestInit): Promise<any> {
  const t = await googleToken();
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}${path}`, {
    ...init, headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json", ...init?.headers } });
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error?.message || `HTTP ${r.status}`);
  return j;
}

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const denverDay = () => new Date().toLocaleDateString("en-US", { timeZone: "America/Denver" });   // "10/7/2026"
const stampedToday = (stamp: unknown) => String(stamp || "").startsWith(denverDay() + " ");
// the serial in Curtis's free-text piano cell: "Schaeffer 23910", "Steinway #154950"
const serialIn = (txt: string) => { const m = /#?\b([A-Z]?\d{3,})\b(?!.*\b[A-Z]?\d{3,}\b)/i.exec(txt || ""); return m ? m[1] : ""; };

type TaskRow = { serial: string; task: string; part: string; step1: string; step1At: string; step2: string; step2At: string };
async function taskRows(): Promise<TaskRow[]> {
  const out = await sheets(PIANO_LOG_ID, `/values/${encodeURIComponent("'Task Status'!A2:H4000")}`);
  return ((out.values || []) as string[][]).map(r => ({ serial: (r[0] || "").trim(), task: (r[1] || "").trim(),
    part: (r[2] || "").trim(), step1: (r[3] || "").trim(), step1At: (r[4] || "").trim(),
    step2: (r[5] || "").trim(), step2At: (r[6] || "").trim() }));
}
async function curtisRows(): Promise<string[][]> {
  const out = await sheets(CURTIS_ID, `/values/${encodeURIComponent("'Requested'!A1:N80")}?valueRenderOption=FORMATTED_VALUE`);
  return (out.values || []) as string[][];
}
async function mapPianos(): Promise<any[]> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(DATA_URL + "?nc=" + Date.now());
      const j = await r.json();
      if (Array.isArray(j.pianos)) return j.pianos;
    } catch { /* cold instance / HTML — retry */ }
  }
  throw new Error("map data unavailable");
}

// plates the list has shown, so one that leaves Curtis's sheet unmarked stays
type Remembered = { pianoText: string; serial: string; priority: number | null; requested: string;
  curtisNote: string; firstSeen: string; lastOnCurtis: string;
  // added by hand (op 'addplate', Mark 11/13): pinned to the top in this order;
  // a "Done" mark from before addedAt doesn't count
  top?: number; addedAt?: string; addedBy?: string };
// "11/13/2026 10:00 AM · Korban" → a sortable 2026-11-13 (null when unreadable)
const stampDay = (st: string) => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(String(st || "").trim());
  return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : null; };
const isoToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
const plateKey = (serial: string, pianoText: string) => serial ? "s:" + norm(serial) : "t:" + norm(pianoText).replace(/\s+/g, " ");
const memStore = () => { try { return getStore({ name: "buffing-list", consistency: "strong" }); } catch { return getStore("buffing-list"); } };
// visible hardware pinned by hand (op 'addhw', Mark 12/3: Steinway 189150 was
// past QC & Assembly with its hardware marked Done when Korban still had its
// casters to buff). A pin skips the usual rules (phase range, card Done, sent
// for plating) and stays at the top, in \`top\` order, with its note, until a
// Buffed / Already done tap made on or after the day it was pinned.
type HwPin = { serial: string; top: number; note: string; addedAt: string; addedBy: string };
async function readPins(): Promise<Record<string, HwPin> | null> {
  try { return ((await memStore().get("hwpins", { type: "json" })) as Record<string, HwPin>) || {}; }
  catch (e) { console.warn("buffing-list: hardware pins unreadable:", String((e as Error).message || e).slice(0, 100)); return null; }
}
async function readMemory(): Promise<Record<string, Remembered> | null> {
  try { return ((await memStore().get("plates", { type: "json" })) as Record<string, Remembered>) || {}; }
  catch (e) { console.warn("buffing-list: plate memory unreadable:", String((e as Error).message || e).slice(0, 100)); return null; }
}

export async function buildLists() {
  const [curtis, tasks, pianos, memory, pinMem] = await Promise.all([curtisRows(), taskRows(), mapPianos(), readMemory(), readPins()]);
  const mem: Record<string, Remembered> = memory ? { ...memory } : {};
  const onCurtis = new Set<string>();
  let memChanged = false;
  const active = pianos.filter(p => p.active && !p.archived);
  const bySerial = new Map<string, any>();
  active.forEach(p => { if (p.serial) bySerial.set(norm(p.serial), p); });
  // for-sale, sale-pending and sold pianos are off Korban's list (Walter 10/7) — by
  // PHASE only since Mark 12/3: the STATUS column's website tags ("Used, For Sale,
  // For Rent, …") are on spec pianos still being rebuilt (Steinway 158577 in PRSB)
  const forSalePhase = (p: any) => !!p && /^(for sale|sale pending|sold)$/i.test(String(p.phase || "").trim());
  // pianos in 1st or 2nd Tuning or Post Sale QC are off the list too (Walter 10/7);
  // so is a Paused piano, and one whose only track is Player Rebuild — player
  // work only, no side tasks (Mark 10/30, same rule as the Store Map's queues)
  const playerOnly = (p: any) => {
    const l = String(p.track || "").split(",").map((t: string) => t.trim()).filter(Boolean)
      .map((t: string) => /^(old\s*)?player(\s*rebuild)?$/i.test(t) ? "Player Rebuild" : t);
    // refurb-only pianos get no replating either (Mark 11/6); Refurbish +
    // Refinish / Rebuild still does
    return l.length > 0 && l.every((t: string) => t === "Player Rebuild" || t === "Refurbish");
  };
  const skipPhase = (p: any) => !!p && (/^((1st|2nd) tuning|post sale qc|paused)$/i.test(String(p.phase || "").trim()) || playerOnly(p));
  // Refurb pianos DO belong on the visible-hardware list (Mark 11/10, request
  // 111026hales80): their hardware is buffed in house, never electroplated.
  // "Refurb" = every track is Refurbish (a Player Rebuild alongside is fine);
  // Refurbish + Refinish / Rebuild is a rebuild and follows the normal rule.
  // Still off the plate-screws list above (Mark 11/6: no replating).
  const tracksOf = (p: any) => String(p.track || "").split(",").map((t: string) => t.trim()).filter(Boolean)
    .map((t: string) => /^(old\s*)?player(\s*rebuild)?$/i.test(t) ? "Player Rebuild" : t);
  const refurbOnly = (p: any) => { const l = tracksOf(p);
    return l.includes("Refurbish") && l.every((t: string) => t === "Player Rebuild" || t === "Refurbish"); };
  const skipHw = (p: any) => /^((1st|2nd) tuning|post sale qc|paused)$/i.test(String(p.phase || "").trim());
  const task = (serial: string, name: string) =>
    tasks.find(t => norm(t.serial) === norm(serial) && norm(t.task) === norm(name) && !t.part);

  // ---- plate screws: Plates section of Curtis's Requested tab ----
  const plates: any[] = [];
  for (let i = 1; i < curtis.length; i++) {
    const r = curtis[i] || [];
    const a = String(r[0] || "");
    if (/^-{3,}\s*plates\s*-{3,}/i.test(a.trim())) continue;   // the section's own banner (row 2)
    if (/small\/medium|in store|^-{3,}/i.test(a.trim())) break;   // next section — end of the Plates list
    const pianoText = String(r[4] || "").trim();
    if (!pianoText) continue;
    const checked = /^true$/i.test(String(r[13] || "").trim());
    const serial = serialIn(pianoText);
    const st = serial ? task(serial, SCREW_TASK) : undefined;
    const doneToday = checked && !!st && stampedToday(st.step2At);
    const mk = plateKey(serial, pianoText);
    onCurtis.add(mk);
    if (checked) { if (mem[mk]) { delete mem[mk]; memChanged = true; } }   // ticked on Curtis's sheet — finished
    else {
      const prev = mem[mk], today = denverDay();
      const next: Remembered = { pianoText, serial, priority: Number(r[1]) || null, requested: String(r[2] || ""),
        curtisNote: String(r[6] || ""), firstSeen: prev ? prev.firstSeen : today, lastOnCurtis: today,
        ...(prev && prev.top ? { top: prev.top, addedAt: prev.addedAt, addedBy: prev.addedBy } : {}) };
      if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) { mem[mk] = next; memChanged = true; }
    }
    if (checked && !doneToday) continue;
    const p = serial ? bySerial.get(norm(serial)) : null;
    // a plate on Curtis's sheet is shop work: only the PHASE decides for-sale here,
    // not the STATUS tags (Mark 12/3: spec Steinway 158577 in PRSB - Downbearing,
    // status "Used, For Sale, For Rent, …", priority 8 unticked, was hidden)
    if (forSalePhase(p) || skipPhase(p)) continue;
    plates.push({ curtisRow: i + 1, priority: Number(r[1]) || null, pianoText, serial,
      requested: String(r[2] || ""), curtisNote: String(r[6] || ""),
      mapRow: p ? p.row : null, phase: p ? p.phase || "" : "", plateHw: p ? p.plateHwStatus || "" : "",
      done: doneToday ? (st!.step2At.split("·")[1] || "").trim() || "done" : "" });
  }
  // ---- plates that left Curtis's sheet unmarked: they stay until Korban marks them ----
  for (const [mk, m] of Object.entries(mem)) {
    if (onCurtis.has(mk)) continue;
    const st = m.serial ? task(m.serial, SCREW_TASK) : undefined;
    const marked = !!st && /^done$/i.test(st.step2) && !!st.step2At
      && !(m.addedAt && (stampDay(st.step2At) || "") < m.addedAt);   // a mark from before it was added by hand doesn't count
    if (marked && !stampedToday(st!.step2At)) { delete mem[mk]; memChanged = true; continue; }   // marked off before today
    const p = m.serial ? bySerial.get(norm(m.serial)) : null;
    if (m.serial && !p && !marked) { delete mem[mk]; memChanged = true; continue; }   // piano delivered / off the map
    if (forSalePhase(p) || skipPhase(p)) continue;
    plates.push({ curtisRow: null, offSheet: true, key: mk, priority: m.priority, pianoText: m.pianoText, serial: m.serial,
      requested: m.requested, curtisNote: m.curtisNote, lastOnCurtis: m.lastOnCurtis, top: m.top || null, addedBy: m.addedBy || "",
      mapRow: p ? p.row : null, phase: p ? p.phase || "" : "", plateHw: p ? p.plateHwStatus || "" : "",
      done: marked ? (st!.step2At.split("·")[1] || "").trim() || "done" : "" });
  }
  // Plates the CARD said were in the hardware queue (a CAP mini-QC pass sets Plate
  // screws "In hardware queue") were listed here below Curtis's from 11/18 to 12/3.
  // Mark 12/3: "don't add any that aren't on Curtis Harper's sheet" — the plate
  // screws list is Curtis's sheet (plus plates it already showed that left the
  // sheet unmarked, and plates added by hand). The card status itself is unchanged.
  // off Curtis's sheet first — he has usually finished the plate, so its screws are needed next
  // plates added by hand first, in the order given; then off Curtis's sheet; then Curtis's order;
  // then the card-only ones, furthest along first.
  // A plate still on Curtis's sheet keeps a hand-given top spot too.
  for (const pl of plates) if (!pl.top && pl.serial) { const m = mem[plateKey(pl.serial, pl.pianoText)]; if (m && m.top) pl.top = m.top; }
  for (const pl of plates) pl.rush = pl.serial ? rushAt(bySerial.get(norm(pl.serial))) : "";
  plates.sort((x, y) => (x.top || 999) - (y.top || 999)
    || (x.rush ? 0 : 1) - (y.rush ? 0 : 1) || String(x.rush || "").localeCompare(String(y.rush || ""))
    || (x.fromCard ? 1 : 0) - (y.fromCard ? 1 : 0)
    || (y.offSheet ? 1 : 0) - (x.offSheet ? 1 : 0)
    || (x.fromCard ? (y.phaseIdx ?? -1) - (x.phaseIdx ?? -1) : (x.priority ?? 999) - (y.priority ?? 999)));
  if (memChanged && memory) {
    try { await memStore().setJSON("plates", mem); }
    catch (e) { console.warn("buffing-list: plate memory not saved:", String((e as Error).message || e).slice(0, 100)); }
  }

  // ---- visible hardware: pianos past CAP, not yet shipped / buffed / done ----
  const hardware: any[] = [];
  // A PARKED piano (Waiting on … / In Queue) counts as the phase it was parked
  // FROM — its LAST WORK PHASE (Mark 11/25: Schiller 20772 sat Waiting on Curtis
  // Harper with its hardware marked In hardware queue and never showed). Only
  // when the card says In hardware queue: "Out for plating" means it's gone.
  // Paused stays off (skipPhase).
  const PARK_RE = /^(waiting on |in queue$)/i;
  for (const p of active) {
    let ph = RETIRED[p.phase] || p.phase || "";
    let parked = "";
    if (PARK_RE.test(ph.trim())) {
      const lw = String(p.lastWorkPhase || (p.logExtras || {})["LAST WORK PHASE"] || "").trim();
      if (!lw || !/^in hardware queue$/i.test(String(p.visibleHwStatus || "").trim())) continue;
      parked = ph; ph = RETIRED[lw] || lw;
    }
    const idx = PHASES.indexOf(ph);
    // Refurb-only pianos are OFF this list (Mark 11/18): the refurbish technician
    // buffs that piano's hardware as part of the refurb phases — it is not Korban's.
    // (They were listed as "Refurb · buff only" from 11/10 to 11/18, request 111026hales80.)
    if (refurbOnly(p)) continue;
    // no track on the card → not Korban's (Mark 12/3): new and resale pianos in
    // Refinishing / QC & Assembly (Hailun 313814, Kemble K80755, Yamaha 312806) had
    // been kept off only by the "For Sale" status tag until the phase-only change.
    // A pin (op 'addhw') still puts any piano on the list.
    if (!tracksOf(p).length) continue;
    // "Not needed" on the card's Visible hardware row (Mark 11/20) keeps it off
    // ... and so does "Done" (Mark 11/20: 28524's lyre and pedals were back on the piano
    // while it still sat on this list — the card is the record once someone marks it)
    if (/^(not needed|done)$/i.test(String(p.visibleHwStatus || "").trim())) continue;
    const refurb = false;
    const inRange = idx >= FIRST && idx <= LAST;
    if (!inRange || !p.serial || forSalePhase(p) || skipPhase(p)) continue;
    const plating = task(p.serial, PLATING_TASK);
    const own = task(p.serial, HW_TASK);
    const sent = plating && (plating.step1At || plating.step2At);
    const ownDone = own && own.step2At;
    let done = "";
    if (sent) { if (plating!.step1At && stampedToday(plating!.step1At)) done = "Prepped for shipping"; else continue; }
    // "Already done" leaves the list at once (Mark 10/7, one-time cleanup) — only
    // Buffed stays visible for the day with its undo
    else if (ownDone) { if (stampedToday(own!.step2At) && !/^already done$/i.test(own!.step2)) done = own!.step2 || "Done"; else continue; }
    const finish = String(p.plateFinish || "").trim();
    hardware.push({ serial: p.serial, mapRow: p.row, phase: parked ? parked + " (was " + ph + ")" : ph, phaseIdx: idx >= 0 ? idx : FIRST - 1, refurb,
      // manufacturer and serial are all Korban needs (Walter 10/7)
      label: [String(p.make || "").trim() || String(p.summary || "").split("/")[0].trim(), "#" + p.serial].filter(Boolean).join(" "),
      summary: String(p.summary || "").slice(0, 80), finish,
      // finish now comes from AL REQUESTED TRIM COLOR (free text allowed): "no plating" / "buff only" wordings mean buff
      // a refurb piano is always buff — whatever the trim-color cell says
      kind: refurb || /no\s*(electro)?plating|buff(ing)? only|^buff/i.test(finish) ? "buff" : finish ? "ship" : "unset", done,
      rush: rushAt(p) });
  }
  hardware.sort((x, y) => (x.rush ? 0 : 1) - (y.rush ? 0 : 1) || String(x.rush || "").localeCompare(String(y.rush || ""))
    || y.phaseIdx - x.phaseIdx || x.label.localeCompare(y.label));

  // ---- hand-pinned visible hardware (op 'addhw', Mark 12/3) — always first ----
  const pins: Record<string, HwPin> = pinMem ? { ...pinMem } : {};
  let pinsChanged = false;
  const pinned: any[] = [];
  for (const [pk, pin] of Object.entries(pins)) {
    const p = bySerial.get(norm(pin.serial));
    if (!p) { delete pins[pk]; pinsChanged = true; continue; }   // left the map
    const own = task(p.serial, HW_TASK);
    const markDay = own && own.step2At ? stampDay(own.step2At) : null;
    let done = "";
    if (markDay && markDay >= pin.addedAt) {
      if (!stampedToday(own!.step2At)) { delete pins[pk]; pinsChanged = true; continue; }   // marked before today
      done = own!.step2 || "Done";
    }
    // a pinned PLATING job (Mark 12/15: Steinway 37055, rush fee, after the Conover)
    // keeps its own row — finish and "Prepped for Shipping" — and only moves up;
    // the pin ends once it is prepped for shipping (on a day before today)
    const plat = task(p.serial, PLATING_TASK);
    const platDay = plat && plat.step1At ? stampDay(plat.step1At) : null;
    if (platDay && platDay >= pin.addedAt && !stampedToday(plat!.step1At)) { delete pins[pk]; pinsChanged = true; continue; }
    const regular = hardware.find(h => norm(h.serial) === norm(p.serial) && h.kind === "ship");
    for (let i = hardware.length - 1; i >= 0; i--) if (norm(hardware[i].serial) === norm(p.serial)) hardware.splice(i, 1);
    if (regular) {
      pinned.push({ ...regular, pinned: true, top: pin.top, note: pin.note || regular.finish, addedBy: pin.addedBy || "" });
      continue;
    }
    const ph = RETIRED[p.phase] || p.phase || "";
    pinned.push({ serial: p.serial, mapRow: p.row, phase: ph, phaseIdx: PHASES.indexOf(ph), refurb: false,
      label: [String(p.make || "").trim() || String(p.summary || "").split("/")[0].trim(), "#" + p.serial].filter(Boolean).join(" "),
      summary: String(p.summary || "").slice(0, 80), finish: pin.note || "buff only", kind: "buff", done,
      pinned: true, top: pin.top, note: pin.note || "", addedBy: pin.addedBy || "", rush: rushAt(p) });
  }
  pinned.sort((x, y) => x.top - y.top);
  if (pinsChanged && pinMem) {
    try { await memStore().setJSON("hwpins", pins); }
    catch (e) { console.warn("buffing-list: hardware pins not saved:", String((e as Error).message || e).slice(0, 100)); }
  }
  return { ok: true, today: denverDay(), plates, hardware: [...pinned, ...hardware] };
}

const LINK = "https://blpstoremap.netlify.app/#report=buffing";

export async function buffingText(): Promise<string> {
  const L = await buildLists();
  const plates = L.plates.filter((p: any) => !p.done);
  const hw = L.hardware.filter((h: any) => !h.done);
  if (!plates.length && !hw.length) return "";
  const day = new Date().toLocaleDateString("en-US", { timeZone: "America/Denver", weekday: "short", month: "numeric", day: "numeric" });
  const lines = [`✨ Korban — this week's buffing priorities, ${day}`];
  if (plates.length) {
    lines.push("Plate screws:");
    plates.slice(0, 3).forEach((p: any, i: number) => lines.push(`${i + 1}. ${p.pianoText}`));
    if (plates.length > 3) lines.push(`+${plates.length - 3} more`);
  }
  if (hw.length) {
    lines.push("Visible hardware to prep:");
    hw.slice(0, 3).forEach((h: any, i: number) => lines.push(`${i + 1}. ${h.label} — ${
      h.kind === "buff" ? "buff only" : h.kind === "ship" ? h.finish : "finish not set"}`));
    if (hw.length > 3) lines.push(`+${hw.length - 3} more`);
  }
  lines.push(`Done one? Tap it: ${LINK}`);
  return lines.join("\n");
}


function cors(origin: string | null) {
  const o = origin && ALLOW.includes(origin) ? origin : ALLOW[0];
  return { "access-control-allow-origin": o, "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS", "content-type": "application/json" };
}
const keyOk = (k: unknown) => {
  const app = process.env.BLP_APP_ACCESS_KEY || "";
  return (!!app && k === app) || String(k || "").trim().toLowerCase() === "pianoman";
};
async function setTask(serial: string, task: string, step: 1 | 2, label: string, on: boolean, by: string) {
  const r = await fetch(TASKS_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: process.env.BLP_APP_ACCESS_KEY || "pianoman", serial, task, part: "", step, label, on, by }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !(j as any).ok) throw new Error((j as any).error || "task save failed " + r.status);
}

export default async (req: Request) => {
  const headers = cors(req.headers.get("origin"));
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers });
  if (req.method === "OPTIONS") return new Response("", { headers });
  try {
    if (req.method === "GET") {
      const u = new URL(req.url);
      if (!keyOk(u.searchParams.get("key"))) return json({ error: "unauthorized" }, 401);
      // ?text=1 previews Korban's morning text without sending anything
      if (u.searchParams.get("text") === "1") return json({ ok: true, text: await buffingText() });
      // ?marks=1&from=YYYY-MM-DD&to=YYYY-MM-DD&who=<first name> — the Hardware
      // Queue taps one person made in a date range (Mark 11/30: Korban's weekly
      // report lists them as "Hardware queue" beside his tunings)
      if (u.searchParams.get("marks") === "1") {
        const from = String(u.searchParams.get("from") || ""), to = String(u.searchParams.get("to") || "");
        const who = String(u.searchParams.get("who") || "").trim().split(/\s+/)[0].toLowerCase();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !who) return json({ error: "from, to, who required" }, 400);
        const [tasks, pianos] = await Promise.all([taskRows(), mapPianos().catch(() => [])]);
        const bySerial = new Map<string, any>();
        (pianos as any[]).forEach(p => { if (p.serial && (p.active || !bySerial.has(norm(p.serial)))) bySerial.set(norm(p.serial), p); });
        const stampOf = (st: string) => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[^·]*·\s*(.+)$/.exec(String(st || "").trim());
          return m ? { day: `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`, by: m[4].trim() } : null; };
        const what = (task: string, step: number, val: string) =>
          task === SCREW_TASK ? "plate screws" + (val && !/^done$/i.test(val) ? ` (${val.toLowerCase()})` : "")
          : task === HW_TASK ? (/already/i.test(val) ? "visible hardware (already done)" : "visible hardware buffed")
          : task === PLATING_TASK ? (step === 1 ? "hardware prepped for plating" : "hardware back from plating") : "";
        const marks: any[] = [];
        for (const t of tasks) {
          if (t.part || ![SCREW_TASK, HW_TASK, PLATING_TASK].includes(t.task)) continue;
          ([[1, t.step1, t.step1At], [2, t.step2, t.step2At]] as [number, string, string][]).forEach(([step, val, at]) => {
            const st = stampOf(at);
            if (!val || !st || st.day < from || st.day > to || st.by.split(/\s+/)[0].toLowerCase() !== who) return;
            const p = bySerial.get(norm(t.serial));
            const make = p ? (String(p.make || "").trim() || String(p.summary || "").replace(/^\d{4}\s+/, "").split(/[\s\/]/)[0]) : "";
            marks.push({ serial: t.serial, label: [make, t.serial].filter(Boolean).join(" "), day: st.day, what: what(t.task, step, val) });
          });
        }
        marks.sort((x, y) => x.day.localeCompare(y.day));
        return json({ ok: true, marks });
      }
      return json(await buildLists());
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const b = (await req.json()) as Record<string, any>;
    if (!keyOk(b.key)) return json({ error: "unauthorized" }, 401);
    const op = String(b.op || ""), on = b.on !== false;
    const serial = String(b.serial || "").trim();
    const by = String(b.by || "").trim().slice(0, 40) || "Team";

    // put a plate on the list by hand, pinned to the top (Mark 11/13: Emerson 67052 and
    // Steinway 289994 had left Curtis's sheet before the list remembered plates).
    // {serial, top?} — top 1 = first; omit to put it after the others added by hand
    if (op === "addplate") {
      if (!serial) return json({ error: "serial required" }, 400);
      const pianos = await mapPianos();
      const p = pianos.find((x: any) => x.active && !x.archived && norm(x.serial) === norm(serial));
      if (!p) return json({ error: "no active piano card with serial " + serial }, 404);
      const store = memStore();
      const mem = ((await store.get("plates", { type: "json" })) as Record<string, Remembered>) || {};
      const label = [String(p.make || "").trim() || String(p.summary || "").split("/")[0].trim(), String(p.serial)].join(" ");
      const tops = Object.values(mem).map(m => m.top || 0);
      const top = Number(b.top) > 0 ? Number(b.top) : Math.max(0, ...tops) + 1;
      const today = denverDay();
      const mk = plateKey(String(p.serial), label);
      mem[mk] = { ...(mem[mk] || { pianoText: label, serial: String(p.serial), priority: null, requested: "", curtisNote: "",
        firstSeen: today, lastOnCurtis: "" }), top, addedAt: isoToday(), addedBy: by };
      await store.setJSON("plates", mem);
      return json({ ok: true, added: label, top });
    }
    // pin a piano's visible hardware to the top (Mark 12/3: Steinway 189150, casters
    // only). {serial, note, top?} — top 1 = first; remove:true takes the pin off
    if (op === "addhw") {
      if (!serial) return json({ error: "serial required" }, 400);
      const store = memStore();
      const pins = ((await store.get("hwpins", { type: "json" })) as Record<string, HwPin>) || {};
      const pk = "s:" + norm(serial);
      if (b.remove) { delete pins[pk]; await store.setJSON("hwpins", pins); return json({ ok: true, removed: serial }); }
      const pianos = await mapPianos();
      const p = pianos.find((x: any) => x.active && !x.archived && norm(x.serial) === norm(serial));
      if (!p) return json({ error: "no active piano card with serial " + serial }, 404);
      const others = Object.entries(pins).filter(([k]) => k !== pk).map(([, v]) => v.top || 0);
      const top = Number(b.top) > 0 ? Number(b.top) : Math.max(0, ...others) + 1;
      // a new top 1 pushes the other pins down one
      if (Number(b.top) > 0) for (const [k, v] of Object.entries(pins)) if (k !== pk && v.top >= top) v.top += 1;
      pins[pk] = { serial: String(p.serial), top, note: String(b.note || "").trim().slice(0, 120), addedAt: isoToday(), addedBy: by };
      await store.setJSON("hwpins", pins);
      return json({ ok: true, pinned: [String(p.make || "").trim(), String(p.serial)].join(" "), top, note: pins[pk].note });
    }
    // a plate that is no longer on Curtis's sheet: record Korban's tap and set the
    // card, with no sheet row to tick (Mark 11/13)
    if (op === "screws" && b.offSheet) {
      if (!serial) return json({ error: "this plate has no serial — mark it on Curtis's sheet" }, 400);
      const notes: string[] = [];
      await setTask(serial, SCREW_TASK, 2, "Done", on, by);
      if (b.mapRow && (on || b.prevHw != null)) {
        const auth = (b.auth && typeof b.auth === "object") ? b.auth : {};
        const r = await fetch(RELAY_URL, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ relayKey: process.env.BLP_APP_ACCESS_KEY || "", pin: "pianoman", action: "setplatehw",
            serial, row: Number(b.mapRow), plateHwStatus: on ? "Buffed" : String(b.prevHw || ""), ...auth }) });
        const j = await r.json().catch(() => ({}));
        notes.push((j as any).ok || (j as any).queued ? "card " + (on ? "set to Buffed" : "restored") : "card not updated");
      }
      return json({ ok: true, notes });
    }
    if (op === "screws") {
      const row = Number(b.curtisRow);
      if (!(row >= 2 && row <= 80)) return json({ error: "bad Curtis row" }, 400);
      // the sheet is edited by hand — make sure the row still holds this plate
      const cur = await sheets(CURTIS_ID, `/values/${encodeURIComponent(`'Requested'!E${row}`)}`);
      const now = String(cur.values?.[0]?.[0] || "").trim();
      if (norm(now) !== norm(b.pianoText)) {
        return json({ error: `Curtis's sheet changed (row ${row} now reads "${now.slice(0, 40)}") — reload the list` }, 409);
      }
      await sheets(CURTIS_ID, `/values/${encodeURIComponent(`'Requested'!N${row}`)}?valueInputOption=USER_ENTERED`,
        { method: "PUT", body: JSON.stringify({ values: [[on ? "TRUE" : "FALSE"]] }) });
      const notes: string[] = ["Curtis's sheet " + (on ? "ticked" : "unticked")];
      if (serial) {
        try { await setTask(serial, SCREW_TASK, 2, "Done", on, by); } catch (e) { notes.push("tap not recorded: " + String((e as Error).message).slice(0, 60)); }
        // undo only restores the card when the page knows what it was before
        if (b.mapRow && (on || b.prevHw != null)) {
          // card's plate hardware status, through the durable relay like the card itself
          const auth = (b.auth && typeof b.auth === "object") ? b.auth : {};
          const r = await fetch(RELAY_URL, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ relayKey: process.env.BLP_APP_ACCESS_KEY || "", pin: "pianoman", action: "setplatehw",
              serial, row: Number(b.mapRow), plateHwStatus: on ? "Buffed" : String(b.prevHw || ""), ...auth }) });
          const j = await r.json().catch(() => ({}));
          notes.push((j as any).ok || (j as any).queued ? "card " + (on ? "set to Buffed" : "restored") : "card not updated");
        }
      }
      return json({ ok: true, notes });
    }
    if (!serial) return json({ error: "serial required" }, 400);
    // the card's Visible hardware status follows Korban's taps (Mark 11/18): prepped
    // for shipping → Out for plating, buffed / already done → Done, undo → back in
    // the hardware queue. Through the durable relay, like the plate screws.
    const cardVisible = async (status: string) => {
      if (!b.mapRow) return "card not updated (no card row)";
      const auth = (b.auth && typeof b.auth === "object") ? b.auth : {};
      const r = await fetch(RELAY_URL, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ relayKey: process.env.BLP_APP_ACCESS_KEY || "", pin: "pianoman", action: "setplatehw",
          serial, row: Number(b.mapRow), visibleHwStatus: status, ...auth }) }).catch(() => null);
      const j = r ? await r.json().catch(() => ({})) : {};
      return (j as any).ok || (j as any).queued ? "card set to " + status : "card not updated";
    };
    if (op === "prepped" || op === "shipped") { await setTask(serial, PLATING_TASK, 1, "Submitted", on, by); return json({ ok: true, notes: [await cardVisible(on ? "Out for plating" : "In hardware queue")] }); }
    if (op === "buffed") { await setTask(serial, HW_TASK, 2, "Buffed", on, by); return json({ ok: true, notes: [await cardVisible(on ? "Done" : "In hardware queue")] }); }
    if (op === "done") { await setTask(serial, HW_TASK, 2, "Already done", on, by); return json({ ok: true, notes: [await cardVisible(on ? "Done" : "In hardware queue")] }); }
    return json({ error: "unknown op" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};
