import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("qc-escalate-cron");
/**
 * Every 10 minutes: any mini-QC request pending >30 min without a manager
 * verdict escalates by text to Mark AND Karmel (once).
 * The 30 min are SHOP minutes (Mark 12/21): 8:00–4:00 Mon–Fri, Mountain time,
 * Thanksgiving / Christmas Day / New Year's Day closed — the same clock as the
 * Store Map's mini-QC queue (app.js shopMinutes, v812). A 3:50 PM Friday
 * request escalates at 8:20 Monday, not 4:20 Friday.
 */
function denverMs(y: number, mo: number, d: number, h: number): number {
  const guess = Date.UTC(y, mo - 1, d, h);
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(guess));
  const g = (k: string) => Number((p.find((x) => x.type === k) || { value: "0" }).value);
  return guess - (Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) - guess);
}
function shopClosedDay(y: number, mo: number, d: number): boolean {
  if (mo === 12 && d === 25) return true;
  if (mo === 1 && d === 1) return true;
  return mo === 11 && d >= 22 && d <= 28 && new Date(Date.UTC(y, 10, d)).getUTCDay() === 4;   // Thanksgiving
}
function shopMinutes(fromMs: number, toMs: number): number {
  if (!(toMs > fromMs)) return 0;
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(fromMs)).split("-").map(Number);
  let day = new Date(Date.UTC(ymd[0], ymd[1] - 1, ymd[2])), total = 0;
  for (let i = 0; i < 400; i++) {
    const y = day.getUTCFullYear(), mo = day.getUTCMonth() + 1, d = day.getUTCDate(), dow = day.getUTCDay();
    if (denverMs(y, mo, d, 0) >= toMs) break;
    if (dow >= 1 && dow <= 5 && !shopClosedDay(y, mo, d)) {
      const a = Math.max(denverMs(y, mo, d, 8), fromMs), b = Math.min(denverMs(y, mo, d, 16), toMs);
      if (b > a) total += b - a;
    }
    day = new Date(Date.UTC(y, mo - 1, d + 1));
  }
  return Math.round(total / 60000);
}
export default async () => {
  const key = process.env.BLP_APP_ACCESS_KEY || "";
  const SB = process.env.SUPABASE_URL || "";
  const sk = process.env.SUPABASE_SERVICE_KEY || "";
  if (!SB || !sk) return;
  const h = { apikey: sk, Authorization: "Bearer " + sk, "Content-Type": "application/json" };
  let escMin = 30;
  try {
    const { loadSettings } = await import("./app-settings.mts");
    const st = (await loadSettings()).settings;
    if (st.qc_escalate_minutes) escMin = Number(st.qc_escalate_minutes) || 30;
  } catch { /* default */ }
  // clock time is a cheap pre-filter (shop minutes can never exceed it); the
  // shop-minute count below decides
  const cutoff = new Date(Date.now() - escMin * 60000).toISOString();
  const now = Date.now();
  const rows = ((await (await fetch(
    `${SB}/rest/v1/qc_requests?status=eq.pending&escalated=eq.false&created=lt.${encodeURIComponent(cutoff)}`,
    { headers: h })).json()) as Array<{ id: number; serial: string; piano: string; phase: string; requested_by: string; created: string }>)
    .filter((q) => shopMinutes(Date.parse(q.created), now) >= escMin);
  let prsbFirst = "Matthew Wessman";
  try {
    const { loadSettings } = await import("./app-settings.mts");
    prsbFirst = (await loadSettings()).settings.qc_inspector_prsb || prsbFirst;
  } catch { /* default */ }
  for (const q of rows) {
    // PRSB requests texted Matthew first (Mark 10/27) — say so in the escalation
    const firstTo = /^PRSB/i.test(q.phase) ? ` — first text went to ${prsbFirst.split(" ")[0]}` : "";
    const msg = `⏰ Mini-QC waiting ${">"}${escMin} min of shop hours —${q.phase} on ${(q.piano ? String(q.piano).trim() + " #" : "#") + q.serial} (requested by ${String(q.requested_by || "").split(" ")[0]}${firstTo}). Inspect: https://blpstoremap.netlify.app/#qc=${q.id}`;
    // during the training month (through 10/3) Brigham owns every mini-QC —
    // silence nudges him again and loops in Mark; afterwards Mark + Karmel
    let escalateTo = ["Mark Hales"];   // Brigham 10/21: mini-QC texts go to Mark only
    try {
      const { loadSettings } = await import("./app-settings.mts");
      const st = (await loadSettings()).settings;
      if (st.qc_escalate_to) escalateTo = st.qc_escalate_to.split(",").map((x: string) => x.trim()).filter(Boolean);
    } catch { /* defaults */ }
    for (const name of escalateTo) {
      await fetch("https://blpsalesapp.netlify.app/.netlify/functions/request-notify", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, name, message: msg }),
      }).catch(() => {});
    }
    await fetch(`${SB}/rest/v1/qc_requests?id=eq.${q.id}`, {
      method: "PATCH", headers: h,
      body: JSON.stringify({ escalated: true, updated: new Date().toISOString() }),
    }).catch(() => {});
  }
};
export const config = { schedule: "*/10 * * * *" };
