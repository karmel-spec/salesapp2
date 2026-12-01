/**
 * Punch timing log (Mark 11/11, after Alex's 48 s clock-in — 111026martin06).
 * Every day / piano clock punch the Store Map makes reports how long it took
 * on the phone, how long Google's part was, how many tries it needed and how
 * it ended. One row per punch in the reports spreadsheet's "Punch Timing" tab
 * (created on first use), so slow punches are numbers, not impressions.
 *
 *   POST (text/plain JSON — no CORS preflight; the app sends and forgets)
 *        {key, who, clock: day|piano, action, ms, googleMs, tries, outcome,
 *         device, net, source, app, at}
 *   GET  ?key&days=14 → {ok, rows: [{at, who, clock, action, secs, googleSecs, tries, outcome, device, net, source, app,
 *                                     locSecs, bridgeSecs, bootSecs, netSecs, waitSecs}]}
 *
 * Since 12/1 (Mark — slow punches were ~1.7 s of Google work and ~9.7 s of
 * everything else) the app also sends where the time went: locMs (the day
 * punch's location fix), bridgeMs (the bridge call's round trip), bootMs (the
 * bridge's start-up), netMs (a tiny request to the Store Map site fired as the
 * punch starts = the phone's connection right then). Columns N-R; R is the
 * estimated wait in line at Google = round trip - Google - start-up - network.
 *
 * Nothing here touches the bridge, the payroll tabs or Supabase.
 */
import { googleToken, REPORT_SHEET } from "./_blp-sched-lib.mts";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("punch-timing");

const TAB = "Punch Timing";
const HEADER = ["Logged (server)", "Punch at", "Who", "Clock", "Action", "Seconds total", "Google seconds",
  "Tries", "Outcome", "Device", "Network", "Source", "App version"];
const HEADER2 = ["Location seconds", "Bridge round trip seconds", "Bridge start-up seconds", "Network ping seconds",
  "Waiting at Google seconds (est.)"];
let header2Done = false;
async function ensureHeader2(tok: string) {
  if (header2Done) return;
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${REPORT_SHEET}/values/${encodeURIComponent(`'${TAB}'!N1:R1`)}?valueInputOption=RAW`,
    { method: "PUT", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ values: [HEADER2] }) });
  if (r.ok) header2Done = true;
}
const ALLOW = ["https://blpstoremap.netlify.app", "http://localhost:8641"];

const s = (v: unknown, n = 80) => String(v ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, n);
const opt = (v: unknown) => (v == null || v === "" ? null : Number(v));
const sec1 = (v: number | null) => (v == null ? "" : Math.round(v / 100) / 10);
const num = (v: unknown) => { const x = Number(v); return isFinite(x) && x >= 0 && x < 3600000 ? x : null; };

async function ensureTab(tok: string) {
  // add the tab + header row once; "already exists" is the normal answer after that
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${REPORT_SHEET}:batchUpdate`, {
    method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [{ addSheet: { properties: { title: TAB, gridProperties: { frozenRowCount: 1 } } } }] }) });
  if (r.ok) await append(tok, HEADER);
}
async function append(tok: string, row: unknown[]) {
  return fetch(`https://sheets.googleapis.com/v4/spreadsheets/${REPORT_SHEET}/values/${encodeURIComponent(`'${TAB}'!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ values: [row] }) });
}

export default async (req: Request) => {
  const origin = req.headers.get("origin");
  const headers = { "access-control-allow-origin": origin && ALLOW.includes(origin) ? origin : ALLOW[0],
    "access-control-allow-headers": "content-type", "content-type": "application/json", "cache-control": "no-store" };
  if (req.method === "OPTIONS") return new Response("", { headers });
  const KEY = process.env.BLP_APP_ACCESS_KEY || "pianoman";
  try {
    if (req.method === "GET") {
      const u = new URL(req.url);
      if ((u.searchParams.get("key") || "") !== KEY) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers });
      const days = Math.min(120, Number(u.searchParams.get("days")) || 14);
      const cut = Date.now() - days * 86400000;
      const tok = await googleToken();
      const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${REPORT_SHEET}/values/${encodeURIComponent(`'${TAB}'!A2:R20000`)}`,
        { headers: { Authorization: "Bearer " + tok } });
      if (!r.ok) return new Response(JSON.stringify({ ok: true, rows: [], note: "no Punch Timing tab yet" }), { headers });
      const vals = ((await r.json()) as { values?: string[][] }).values || [];
      // "Claude test" rows are the deploy check's own (11/11) — never real punches
      const rows = vals.filter(v => new Date(v[1] || v[0]).getTime() >= cut && !/^claude test/i.test(String(v[2] || ""))).map(v => ({
        at: v[1] || v[0], who: v[2], clock: v[3], action: v[4], secs: Number(v[5]) || 0, googleSecs: v[6] === "" ? null : Number(v[6]),
        tries: Number(v[7]) || 0, outcome: v[8], device: v[9], net: v[10], source: v[11], app: v[12],
        locSecs: opt(v[13]), bridgeSecs: opt(v[14]), bootSecs: opt(v[15]), netSecs: opt(v[16]), waitSecs: opt(v[17]) }));
      return new Response(JSON.stringify({ ok: true, rows }), { headers });
    }
    if (req.method !== "POST") return new Response(JSON.stringify({ error: "POST or GET" }), { status: 405, headers });
    let b: Record<string, unknown> = {};
    try { b = JSON.parse(await req.text()); } catch { return new Response(JSON.stringify({ error: "bad json" }), { status: 400, headers }); }
    if (s(b.key) !== KEY) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers });
    // backfill (Mark 11/11): a phone's own saved history of its last punches
    // (kept for the dashboard's "last punch took" line), sent once — many rows
    if (Array.isArray(b.batch)) {
      const who = s(b.who, 60);
      if (!who) return new Response(JSON.stringify({ error: "who required" }), { status: 400, headers });
      const rows = (b.batch as Array<Record<string, unknown>>).slice(0, 20).map(e => {
        const ms2 = num(e.ms); const at2 = new Date(s(e.at, 40)); const g2 = num(e.googleMs);
        if (ms2 == null || isNaN(at2.getTime())) return null;
        const act = s(e.action, 20);
        return [new Date().toISOString(), at2.toISOString(), who, /^day/.test(act) ? "day" : "piano", act,
          Math.round(ms2 / 100) / 10, g2 == null || g2 === 0 ? "" : Math.round(g2 / 100) / 10, "",
          "ok (from phone history)", s(b.device, 10), "", "phone history", s(b.app, 10)];
      }).filter(Boolean) as unknown[][];
      if (!rows.length) return new Response(JSON.stringify({ ok: true, added: 0 }), { headers });
      const tokB = await googleToken();
      const put = () => fetch(`https://sheets.googleapis.com/v4/spreadsheets/${REPORT_SHEET}/values/${encodeURIComponent(`'${TAB}'!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        { method: "POST", headers: { Authorization: "Bearer " + tokB, "Content-Type": "application/json" }, body: JSON.stringify({ values: rows }) });
      let rb = await put();
      if (!rb.ok && /Unable to parse range|not found/i.test(await rb.text())) { await ensureTab(tokB); rb = await put(); }
      return new Response(JSON.stringify({ ok: rb.ok, added: rb.ok ? rows.length : 0 }), { status: rb.ok ? 200 : 502, headers });
    }
    const ms = num(b.ms);
    if (ms == null || !s(b.who)) return new Response(JSON.stringify({ error: "who and ms required" }), { status: 400, headers });
    const g = num(b.googleMs);
    const at = new Date(s(b.at, 40));
    const row = [new Date().toISOString(), isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString(),
      s(b.who, 60), s(b.clock, 10), s(b.action, 20), Math.round(ms / 100) / 10, g == null ? "" : Math.round(g / 100) / 10,
      Math.min(9, Number(b.tries) || 0), s(b.outcome, 140), s(b.device, 10), s(b.net, 10), s(b.source, 30), s(b.app, 10)];
    const loc = num(b.locMs), br = num(b.bridgeMs), boot = num(b.bootMs), net = num(b.netMs);
    const wait = br == null ? null : Math.max(0, br - (g || 0) - (boot || 0) - (net || 0));
    row.push(sec1(loc), sec1(br), sec1(boot), sec1(net), sec1(wait));
    const tok = await googleToken();
    await ensureHeader2(tok).catch(() => {});
    let r = await append(tok, row);
    if (!r.ok) {
      const txt = await r.text();
      if (/Unable to parse range|not found/i.test(txt)) { await ensureTab(tok); r = await append(tok, row); }
    }
    return new Response(JSON.stringify({ ok: r.ok }), { status: r.ok ? 200 : 502, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message || e).slice(0, 200) }), { status: 500, headers });
  }
};

export const config = { path: "/.netlify/functions/punch-timing" };
