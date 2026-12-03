/**
 * FAST personal clock feed (Brigham 9/3): payroll punches + piano sessions
 * straight from the sheets via the service account (~0.5s), so every team
 * member can verify their own clock-ins even when Apps Script is slow.
 * GET ?key&days=16 → {ok, pay:[{tech,start,end,minutes}], tl:[{tech,serial,piano,phase,start,end,minutes}]}
 */
import * as crypto from "node:crypto";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("clock-history");
const SHEET_ID = "11RoeVRETag5rZYX6_tEH-rf6x8JL0JeZU0P5AT0WI-I";
// + the Shop App (12/3): its weekly-report check reads which phase a tech clocked on a piano that week
const ALLOW = ["https://blpstoremap.netlify.app", "http://localhost:8641", "https://blpshop.netlify.app", "http://localhost:4180", "http://localhost:8650"];
let tok: { t: string; e: number } | null = null;
async function gt(): Promise<string> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
  const key = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  const now = Math.floor(Date.now() / 1000);
  if (tok && tok.e > now + 60) return tok.t;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const hd = b64({ alg: "RS256", typ: "JWT" });
  const cl = b64({ iss: email, scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const sg = crypto.createSign("RSA-SHA256"); sg.update(`${hd}.${cl}`);
  const sig = sg.sign(key).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${hd}.${cl}.${sig}` }) });
  const j = (await r.json()) as { access_token: string; expires_in: number };
  tok = { t: j.access_token, e: now + j.expires_in };
  return j.access_token;
}
export default async (req: Request) => {
  const origin = req.headers.get("origin");
  const headers = { "access-control-allow-origin": origin && ALLOW.includes(origin) ? origin : ALLOW[0],
    "access-control-allow-headers": "content-type", "content-type": "application/json", "cache-control": "no-store" };
  if (req.method === "OPTIONS") return new Response("", { headers });
  const u = new URL(req.url);
  if ((u.searchParams.get("key") || "") !== (process.env.BLP_APP_ACCESS_KEY || "")) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers });
  }
  // full=1 (Walter 10/1): the Store Map's Time Clock Adjustments / Payroll /
  // Job-costing reports read the same two tabs with the bridge's own row
  // shape — sheet row number, date, source, note and the Void stamp — so a
  // punch can be edited from them. The bridge's fn=payrollrows / fn=timelog
  // reads of those tabs were taking 10–90 s under Google's throttling; this
  // is the same ~1 s Sheets API read. No payroll epoch and up to 730 days,
  // exactly like the bridge, so row counts match either way.
  const full = u.searchParams.get("full") === "1";
  const days = Math.min(full ? 730 : 60, Number(u.searchParams.get("days")) || 16);
  const cutoff = Date.now() - days * 86400000;
  try {
    const t = await gt();
    // both modes read through the Void columns (H / J): a voided punch is
    // not a punch (Mark 10/2 — his voided double clock-in kept showing on his
    // dashboard and doubling his day's hours)
    const ranges = full ? ["Payroll Clock!A2:H8000", "Time Log!A2:J8000", "Clock Fix Requests!A2:F8000"] : ["Payroll Clock!A2:H4000", "Time Log!A2:J8000"];
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchGet?` +
      ranges.map((x) => "ranges=" + encodeURIComponent(x)).join("&"),
      { headers: { Authorization: "Bearer " + t } });
    if (!r.ok) throw new Error("sheets " + r.status);
    const d = (await r.json()) as { valueRanges: Array<{ values?: string[][] }> };
    const okd = (v: string) => { const x = new Date(v).getTime(); return !isNaN(x) && x >= cutoff; };
    // payroll day-clock officially began 9/1/2026 (Brigham 9/3) — earlier
    // day punches were trial rows and never show on dashboards. Piano
    // Time Log history has no epoch: it's all real work.
    const PAY_EPOCH = new Date("2026-09-01T00:00:00-06:00").getTime();
    const okPay = (v: string) => { const x = new Date(v).getTime(); return !isNaN(x) && x >= Math.max(cutoff, PAY_EPOCH); };
    if (full) {
      const s = (x: unknown) => String(x ?? "");
      const payF: object[] = [], tlF: object[] = [];
      (d.valueRanges[0]?.values || []).forEach((v, i) => {   // i + 2 = sheet row, same as the bridge
        if (!v[0] || !v[2] || !okd(v[2])) return;
        payF.push({ row: i + 2, tech: s(v[0]), date: s(v[1]), start: s(v[2]), end: s(v[3]), minutes: Number(v[4]) || 0,
          source: s(v[5]), note: s(v[6]), voided: s(v[7]) });
      });
      (d.valueRanges[1]?.values || []).forEach((v, i) => {
        if (!v[0] || !v[4] || !okd(v[4])) return;
        tlF.push({ row: i + 2, tech: s(v[0]), serial: s(v[1]), piano: s(v[2]), phase: s(v[3]), start: s(v[4]), end: s(v[5]),
          minutes: Number(v[6]) || 0, source: s(v[7]), voided: s(v[9]) });
      });
      // the team's clock-fix requests, newest first, same shape as the bridge's
      // fn=clockfixes: WHEN is a date cell, shown the way the bridge shows it
      // ("Oct 1, 11:13 AM" — the sheet's own display is "10/1/2026 11:13:49")
      const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const fmtWhen = (raw: string) => {
        const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?$/.exec(raw.trim());
        if (!m) return raw;
        const h = Number(m[4] || 0);
        return `${MON[Number(m[1]) - 1]} ${Number(m[2])}, ${h % 12 || 12}:${m[5] || "00"} ${h < 12 ? "AM" : "PM"}`;
      };
      const fixes: object[] = [];
      (d.valueRanges[2]?.values || []).forEach((v, i) => {
        if (!v[0]) return;
        fixes.push({ row: i + 2, when: fmtWhen(s(v[0])), who: s(v[1]), clock: s(v[2]), serial: s(v[3]), note: s(v[4]), status: s(v[5]) || "open" });
      });
      fixes.reverse();
      return new Response(JSON.stringify({ ok: true, full: true, days, pay: payF.slice(0, 8000), tl: tlF.slice(0, 8000), fixes: fixes.slice(0, 200) }), { headers });
    }
    const pay = (d.valueRanges[0]?.values || [])
      .filter((v) => v[0] && v[2] && okPay(v[2]) && !String(v[7] || "").trim())
      .map((v) => ({ tech: String(v[0]), start: String(v[2]), end: String(v[3] || ""), minutes: Number(v[4]) || 0, note: String(v[6] || "") }));
    const tl = (d.valueRanges[1]?.values || [])
      .filter((v) => v[0] && v[4] && okd(v[4]) && !String(v[9] || "").trim())
      .map((v) => ({ tech: String(v[0]), serial: String(v[1] || ""), piano: String(v[2] || ""), phase: String(v[3] || ""),
        start: String(v[4]), end: String(v[5] || ""), minutes: Number(v[6]) || 0 }));
    return new Response(JSON.stringify({ ok: true, pay, tl }), { headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message || e) }), { status: 502, headers });
  }
};
