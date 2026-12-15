/** Shared helpers for the scheduled BLP shop jobs (Netlify scheduled functions run in UTC). */
import * as crypto from "node:crypto";
export const REPORT_SHEET = "11RoeVRETag5rZYX6_tEH-rf6x8JL0JeZU0P5AT0WI-I";
export const BRIDGE = "https://script.google.com/macros/s/AKfycbxY4BKnr_Tr0iCTc9itCWhNYLvgszmkI1IoYSkbBWpyAqRtWI-yaUkJQjcVdgG58KXt/exec";
export const SITE = "https://blpsalesapp.netlify.app";
export const KEY = () => process.env.BLP_APP_ACCESS_KEY || "pianoman";
let tokenCache: { token: string; exp: number } | null = null;
export async function googleToken(): Promise<string> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
  const key = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!email || !key) throw new Error("Google service account env not set");
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.exp > now + 60) return tokenCache.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT" });
  const claims = b64({ iss: email, scope: "https://www.googleapis.com/auth/spreadsheets", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const signer = crypto.createSign("RSA-SHA256"); signer.update(`${header}.${claims}`);
  const signature = signer.sign(key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${header}.${claims}.${signature}` }) });
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status})`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: j.access_token, exp: now + j.expires_in };
  return j.access_token;
}
export async function sheetGet(id: string, range: string): Promise<string[][]> {
  const t = await googleToken();
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(range)}?majorDimension=ROWS`, { headers: { Authorization: "Bearer " + t } });
  if (!r.ok) throw new Error(`sheet read ${range} failed (${r.status})`);
  return ((await r.json()) as { values?: string[][] }).values || [];
}
export async function sheetAppend(id: string, tab: string, row: unknown[]) {
  const t = await googleToken();
  await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(`'${tab}'!A1`)}:append?valueInputOption=RAW`,
    { method: "POST", headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" }, body: JSON.stringify({ values: [row] }) });
}
export async function notify(name: string, message: string): Promise<{ ok: boolean; sent?: boolean; reason?: string }> {
  for (let a = 0; a < 2; a++) {
    try {
      const r = await fetch(SITE + "/.netlify/functions/request-notify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: KEY(), name, message }) });
      const j = (await r.json()) as { ok: boolean; sent?: boolean; reason?: string };
      if (j && (j.sent || j.reason)) return j;
    } catch { /* retry */ }
    await new Promise(res => setTimeout(res, 15000));
  }
  return { ok: false, sent: false, reason: "relay unreachable" };
}
/** Bridge GET with retry through Google's deploy-time ping/HTML answers. */
export async function bridgeGet(qs: string, want: (j: any) => boolean, tries = 5): Promise<any> {
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(BRIDGE + "?" + qs, { redirect: "follow", signal: AbortSignal.timeout(45000) });
      const txt = await r.text();
      let j: any = null; try { j = JSON.parse(txt); } catch { j = null; }
      if (j && want(j)) return j;
    } catch { /* retry */ }
    await new Promise(res => setTimeout(res, 20000));
  }
  return null;
}
export function denver(d = new Date()) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hour12: false }).formatToParts(d);
  const g = (t: string) => p.find(x => x.type === t)?.value || "";
  return { weekday: g("weekday"), y: +g("year"), m: +g("month"), d: +g("day"), h: +g("hour") % 24, min: +g("minute") };
}
export const denverStamp = (d = new Date()) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);

/* Bottleneck entries are [title, body] pairs — the Planner renders bn[0] as
 * the heading and bn[1] as the text. On 9/25 a revision came back with 33
 * plain STRINGS in plan.bottlenecks (per-piano reconciliation notes), so the
 * Manager Clarification list showed one-letter headings ("T", "2", "1"…).
 * Coerce anything that is not a pair into one; drop empties. */
export function normalizeBottlenecks(list: unknown): string[][] {
  if (!Array.isArray(list)) return [];
  const out: string[][] = [];
  for (const b of list) {
    if (Array.isArray(b)) { const t = String(b[0] ?? "").trim(); if (t) out.push([t, String(b[1] ?? "").trim()]); continue; }
    if (b && typeof b === "object") { const o = b as Record<string, unknown>; const t = String(o.title ?? o.name ?? "").trim(); if (t) out.push([t, String(o.body ?? o.text ?? o.detail ?? "").trim()]); continue; }
    const str = String(b ?? "").trim(); if (!str) continue;
    const m = /^(.{6,90}?)(?:\s+[—–-]\s+|:\s+)(.+)$/s.exec(str);
    out.push(m ? [m[1].trim(), m[2].trim()] : [str.slice(0, 90), str.length > 90 ? str : ""]);
  }
  return out;
}

/** Pianos whose plate is out and not yet refinished (the PLATE READY FOR RESTRINGING rule, Walter 10/13):
 * card PLATE STATUS Removed / Plate storage — BEFORE / At Curtis Harper. The weekly
 * draft gave Alex "Steinway 3536 - Restringing" with its plate still in BEFORE storage;
 * the Planner never saw plate status. Approve holds such blocks too. "" if unreadable. */
export async function plateHoldText(): Promise<string> {
  try {
    const r = await fetch("https://blpstoremap.netlify.app/api/data", { signal: AbortSignal.timeout(20000) });
    const d = await r.json() as { pianos?: { make?: string; serial?: string; phase?: string; plateStatus?: string }[] };
    const held = (d.pianos || []).filter(p => p.serial && /^(removed|plate storage\s*\W*\s*before|at curtis)/i.test(String(p.plateStatus || "").trim()));
    return held.map(p => `${String(p.make || "").trim()} ${p.serial} (${p.phase || "no phase"}): ${String(p.plateStatus).trim()}`).join("\n");
  } catch { return ""; }
}

/** Plates back from Curtis Harper (Mark 10/30): card PLATE STATUS "Plate storage —
 * AFTER" — each one is ready to restring, in shop-queue order (Lupita's through
 * Thanksgiving; from the week of 11/30 any technician — no dedicated restringer).
 * One line per piano with its phase and queue #. "" if unreadable or none. */
export async function plateReadyText(): Promise<string> {
  try {
    const r = await fetch("https://blpstoremap.netlify.app/api/data", { signal: AbortSignal.timeout(20000) });
    const d = await r.json() as { pianos?: { make?: string; serial?: string; phase?: string; plateStatus?: string; queuePos?: number; active?: boolean }[] };
    const ready = (d.pianos || []).filter(p => p.active && p.serial && /^plate storage\s*\W*\s*after/i.test(String(p.plateStatus || "").trim()))
      .sort((a, b) => (a.queuePos || 999) - (b.queuePos || 999));
    return ready.map(p => `${String(p.make || "").trim()} ${p.serial} (${p.phase || "no phase"}${p.queuePos ? ", queue #" + p.queuePos : ""})`).join("\n");
  } catch { return ""; }
}

/** Which technicians a notes run may change (Mark 10/30): the techs the notes
 * are written for, any tech named inside a note's text ("Garrett: swap with
 * Jake" touches Jake), and everyone when there is a GLOBAL note. On 10/30 the
 * model took Hunter off Steinway 451912 — no note named him — because "someone
 * needs to continue the CAP" Avery had just left. Keys are plan tech names,
 * lower-cased; null = no limit. */
export function allowedTechs(plan: any, notes: Record<string, unknown>, globalTxt: string): Set<string> | null {
  if (String(globalTxt || "").trim()) return null;
  const key = (n: unknown) => String(n || "").trim().toLowerCase();
  const first = (n: unknown) => key(n).split(/\s+/)[0];
  const techs: string[] = (plan?.techs || []).map((t: any) => key(t.name)).filter(Boolean);
  const out = new Set<string>();
  const noteText = Object.entries(notes || {}).filter(([, v]) => String(v || "").trim());
  for (const [who] of noteText) {
    const k = key(who), f = first(who);
    for (const t of techs) if (t === k || t.split(/\s+/)[0] === f) out.add(t);
  }
  const blob = noteText.map(([, v]) => String(v)).join("\n");
  for (const t of techs) {
    const f = t.split(/\s+/)[0];
    if (f.length >= 3 && new RegExp("\\b" + f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(blob)) out.add(t);
  }
  return out;
}

/** Two technicians on the same piano AND phase on one day (Mark 10/30): one tech
 * per phase unless a note pairs them. Different phases on one piano may overlap
 * (restringing + DHRT, keytops alongside anything) — that is not flagged. The
 * phase is the title after " - " ("Steinway 211935 - CAP"); serial = the first
 * 4+ character token with a digit. Returns one line per piano + phase. */
export function doubleStaffed(plan: any): string[] {
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
  const serialOf = (title: string) => (String(title || "").match(/\b(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,}\b/i) || [""])[0].toUpperCase();
  const phaseOf = (title: string) => {
    const m = /\s[-–—]\s(.+)$/.exec(String(title || ""));
    return (m ? m[1] : "").replace(/\(see notes\)/i, "").replace(/\s+/g, " ").trim().toLowerCase();
  };
  const byKey = new Map<string, { label: string; days: Map<number, Set<string>> }>();
  for (const t of (plan?.techs || [])) {
    (t.days || []).forEach((day: any[], di: number) => (day || []).forEach((b: any[]) => {
      const kind = String((b || [])[2] || ""), title = String((b || [])[3] || "");
      if (/^(misc|tune|qc)$/i.test(kind)) return;   // standing blocks, tunings and QCs ride along with the shop work
      const sn = serialOf(title), ph = phaseOf(title);
      if (!sn || !ph) return;
      const k = sn + "|" + ph;
      const e = byKey.get(k) || { label: title.replace(/\(see notes\)/i, "").trim(), days: new Map() };
      (e.days.get(di) || e.days.set(di, new Set()).get(di)!).add(String(t.name || "").split(/\s+/)[0]);
      byKey.set(k, e);
    }));
  }
  const out: string[] = [];
  for (const [, e] of byKey) {
    const hits = [...e.days.entries()].filter(([, who]) => who.size > 1);
    if (!hits.length) continue;
    const who = new Set<string>(); hits.forEach(([, w]) => w.forEach(x => who.add(x)));
    out.push(`${e.label} — ${[...who].join(" + ")} on ${hits.map(([d]) => DAYS[d]).join(", ")}`);
  }
  return out;
}

/** The Tuning Queue (Walter 10/14): pianos Korban marked "Needs tuning" on the
 * Showroom Tuning Check that nobody has booked — computed by the Store Map's
 * /api/data (tuningQueue), ⚡ ASAP first, then walk order. They fill Korban's
 * open 8:00 (showroom) slots after Store Map requests (Mark 11/12). "" if unreadable. */
/** Deliveries + booked tunings for the Planner (Mark 11/13: "apply the delivery rules" came
 *  back as a question — the model had neither the moving calendar nor the tuning calendar,
 *  so it could not tell whether a tuning was needed or already booked). From the Store Map
 *  data feed: moving-calendar events from today through the Sunday after the plan week,
 *  each with the serial(s) it names (or NO SERIAL), and the 03-In Store Tuning calendar's
 *  upcoming bookings through the same day. "" when the feed can't be read. */
export async function deliveryContextText(weekStart: string, bridgeUrl = ""): Promise<string> {
  try {
    type Feed = { pianos?: any[]; events?: { date: string; time?: string; summary?: string; description?: string }[];
      tunings?: { upcoming?: string[][] } };
    const r = await fetch("https://blpstoremap.netlify.app/api/data?scope=active", { signal: AbortSignal.timeout(20000) });
    const d = await r.json() as Feed;
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
    const ws = /^\d{4}-\d{2}-\d{2}$/.test(weekStart || "") ? weekStart : today;
    const endD = new Date(ws + "T12:00:00Z"); endD.setUTCDate(endD.getUTCDate() + 6);
    const end = endD.toISOString().slice(0, 10);
    const pianos = (d.pianos || []).filter((p: any) => p.active && p.serial);
    const fold = (t: string) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const names = (txt: string) => {
      const T = fold(txt), out: string[] = [];
      for (const p of pianos) {
        for (const sn of String(p.serial).split(/\s*\/\s*/)) {
          const s = fold(sn).trim(); if (s.length < 3) continue;
          const re = s.length >= 5 ? new RegExp("(^|[^a-z0-9])" + s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^a-z0-9]|$)")
            : new RegExp(fold(String(p.make || "").split(/\s+/)[0]).replace(/[^a-z]/g, "") + "[^a-z0-9]{1,3}#?" + s + "([^a-z0-9]|$)");
          if (re.test(T)) { out.push(`${p.summary || p.make || "piano"} #${p.serial} (phase ${p.phase || "—"}${p.section ? ", " + p.section : ""})`); break; }
        }
      }
      return out;
    };
    // DELIVERY = the event's title says deliver/delivery, or its form says "Purpose : sale" (Mark 11/13: only
    // those may raise a "which serial?" question — pickups, customer-to-customer moves and outside trips need nothing)
    const isDelivery = (e: { summary?: string; description?: string }) =>
      /\bdeliver(y|ies|ed|ing)?\b/i.test(String(e.summary || "")) || /purpose\s*:\s*sale\b/i.test(String(e.description || ""));
    const ev = (d.events || []).filter(e => e.date >= today && e.date <= end)
      .map(e => { const txt = `${e.summary || ""} ${e.description || ""}`; const n = names(txt);
        return `${e.date} ${e.time || ""} — [${isDelivery(e) ? "DELIVERY" : "not a delivery"}] ${String(e.summary || "").slice(0, 120)}${e.description ? " | " + String(e.description).replace(/\s+/g, " ").slice(0, 160) : ""}\n    pianos named: ${n.length ? n.join("; ") : "NO SERIAL"}`; });
    const tun = ((d.tunings && d.tunings.upcoming) || []).filter(t => t[0] >= today && t[0] <= end)
      .map(t => `${t[0]} ${t[1]} — ${String(t[2] || "").slice(0, 110)}`);
    // the 20-QC & Showroom Repairs calendar (Mark 11/13: a QC booked by hand was invisible, so the
    // Planner could add a second pre-delivery QC — Approve only dedupes tunings)
    let qc: string[] | null = null;
    if (bridgeUrl) {
      try {
        const q = await fetch(`${bridgeUrl}?fn=calevents&key=pianoman&cal=qualitycontrol.blp@gmail.com&from=${today}T00:00:00-07:00&to=${end}T23:59:59-07:00`,
          { redirect: "follow", signal: AbortSignal.timeout(25000) });
        const qj = await q.json() as { events?: { title: string; start: string; allDay?: boolean }[] };
        if (Array.isArray(qj.events)) qc = qj.events.filter(e => !e.allDay).map(e => {
          const t = new Date(e.start);
          const day = t.toLocaleDateString("en-CA", { timeZone: "America/Denver" });
          const hm = t.toLocaleTimeString("en-GB", { timeZone: "America/Denver", hour: "2-digit", minute: "2-digit" });
          return `${day} ${hm} — ${String(e.title || "").slice(0, 110)}`; });
      } catch { /* QC calendar unreadable — said below */ }
    }
    return `MOVING CALENDAR (today through ${end}) — only events marked [DELIVERY] owe a pre-delivery tune + QC:\n${ev.join("\n") || "(nothing)"}\n\n`
      + `BOOKED ON THE 03-IN STORE TUNING CALENDAR (today through ${end}):\n${tun.join("\n") || "(nothing)"}\n\n`
      + `BOOKED ON THE 20-QC & SHOWROOM REPAIRS CALENDAR (today through ${end}):\n${qc ? (qc.join("\n") || "(nothing)") : "(could not be read this run — before adding a pre-delivery QC, say in changes that the QC calendar was not checked)"}\n\n`;
  } catch { return ""; }
}

/** Field appointments live on each field tech's OWN calendar (Alex, McKinly). The Friday draft
 *  copies them into the plan, but a later cancellation never reached the Planner (Mark 11/13: Alex's
 *  Thursday Woodland Hills tuning was turned into an all-day "*CANCELLED*" note after the draft).
 *  For every tech with a "Field…" block in the plan: their calendar for the plan week (Mon–Sat),
 *  timed events with times, all-day ones flagged. "" when there are none or nothing can be read. */
export async function fieldCalendarText(plan: any, bridgeUrl: string): Promise<string> {
  try {
    const ws = String(plan?.weekStart || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ws) || !bridgeUrl) return "";
    const isField = (t: unknown) => /^\s*field\b|\bfield\s*:/i.test(String(t || ""));
    const techs = (plan.techs || []).filter((t: any) => (t.days || []).some((d: any[]) => (d || []).some((b: any[]) => isField(b && b[3]))))
      .map((t: any) => String(t.name || "").trim().split(/\s+/)[0]).filter(Boolean);
    if (!techs.length) return "";
    const end = new Date(ws + "T12:00:00Z"); end.setUTCDate(end.getUTCDate() + 5);
    const endD = end.toISOString().slice(0, 10);
    const fmt = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/Denver", weekday: "short", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
    const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: "America/Denver", weekday: "short", month: "numeric", day: "numeric" });
    const out: string[] = [];
    for (const name of techs) {
      try {
        const r = await fetch(`${bridgeUrl}?fn=calevents&key=pianoman&cal=${encodeURIComponent(name)}&from=${ws}T00:00:00-07:00&to=${endD}T23:59:59-07:00`,
          { redirect: "follow", signal: AbortSignal.timeout(25000) });
        const j = await r.json() as { events?: { title: string; start: string; end: string; allDay?: boolean }[]; error?: string };
        if (!Array.isArray(j.events)) { out.push(`${name}: (calendar could not be read — keep the plan's field blocks as they are)`); continue; }
        const lines = j.events.filter(e => !/^Applied from the Shop Manager/i.test(String((e as any).description || "")))
          .map(e => e.allDay ? `  ${day(e.start)} ALL-DAY NOTE: ${String(e.title || "").slice(0, 110)}`
            : `  ${fmt(e.start)}–${new Date(e.end).toLocaleTimeString("en-US", { timeZone: "America/Denver", hour: "numeric", minute: "2-digit" })}: ${String(e.title || "").slice(0, 110)}`);
        out.push(`${name}:\n${lines.join("\n") || "  (nothing on the calendar)"}`);
      } catch { out.push(`${name}: (calendar could not be read — keep the plan's field blocks as they are)`); }
    }
    return `FIELD TECH CALENDARS — the live source for every 'Field…' block (plan week ${ws} to ${endD}):\n${out.join("\n")}\n\n`;
  } catch { return ""; }
}

/** 🚀 RUSH FEE pianos (Mark 12/15, Steinway 37055): the client paid a rush fee,
 * so the piano goes right after any ⭐ top-priority pin in every queue until it
 * is delivered. The card's RUSH FEE cell holds "yyyy-MM-dd by <name>"; oldest
 * rush first. One line per piano with its phase. "" if unreadable or none. */
export async function rushText(): Promise<string> {
  try {
    const r = await fetch("https://blpstoremap.netlify.app/api/data?scope=active", { signal: AbortSignal.timeout(20000) });
    const d = await r.json() as { pianos?: { make?: string; serial?: string; phase?: string; rush?: string; active?: boolean }[] };
    const at = (p: { rush?: string }) => String(p.rush || "").trim().slice(0, 10);
    const list = (d.pianos || []).filter(p => p.active !== false && p.serial && at(p) && !/^delivered$/i.test(String(p.phase || "").trim()))
      .sort((a, b) => at(a).localeCompare(at(b)));
    return list.map(p => `${String(p.make || "").trim()} ${p.serial} (${p.phase || "no phase"}, ${/^\d{4}-\d{2}-\d{2}$/.test(at(p)) ? "rush since " + at(p) : "rush fee noted in the Piano Log"})`).join("\n");
  } catch { return ""; }
}

export async function tuningQueueText(): Promise<string> {
  try {
    type TQ = { tuningQueue?: { rank: number; serial: string; piano: string; spot: string; asap: boolean; note: string }[]; tuningQueuePending?: string };
    let d: TQ = {};
    // a freshly started data instance answers before the tuning calendar is in — ask again
    for (let a = 0; a < 3; a++) {
      const r = await fetch("https://blpstoremap.netlify.app/api/data?scope=active", { signal: AbortSignal.timeout(20000) });
      d = await r.json() as TQ;
      if (d.tuningQueue || !d.tuningQueuePending) break;
      await new Promise(res => setTimeout(res, 15000));
    }
    return (d.tuningQueue || []).map(q => `${q.rank}. ${q.asap ? "⚡ ASAP " : ""}${q.piano} #${q.serial} (spot ${q.spot || "?"})${q.note ? " — " + q.note : ""}`).join("\n");
  } catch { return ""; }
}
