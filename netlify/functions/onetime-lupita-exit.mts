/**
 * ONE-TIME (Mark 11/30): Lupita Chavoya's last day was Wed 11/25 — take her
 * off the weekly planner's sheets on the report sheet:
 *   · Team Schedule — her row deleted (the planner reads shift hours here)
 *   · Tech Calendars — her row deleted (Approve writes to these calendars)
 *   · Tech Phones — Reminders on? = NO (row kept, like other former techs)
 *   · App Settings spanish_team — "Lupita Chavoya" / "Guadalupe Chavoya" out
 * Guarded: each row found by name at run time, exactly one match or it stops.
 * Dry run first; removed from the repo right after it runs.
 *   POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const NAME_RE = /^(lupita|guadalupe)(\s+chavoya)?$/i;

export default async (req: Request) => {
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  const out = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers });
  if (req.method !== "POST") return out({ error: "POST" }, 405);
  let b: Record<string, unknown> = {};
  try { b = JSON.parse(await req.text()); } catch { return out({ error: "bad json" }, 400); }
  if (String(b.key || "") !== KEY()) return out({ error: "unauthorized" }, 401);
  try {
    const tok = await googleToken();
    const api = `https://sheets.googleapis.com/v4/spreadsheets/${REPORT_SHEET}`;
    const auth = { Authorization: "Bearer " + tok, "Content-Type": "application/json" };
    const get = async (rng: string) => {
      const r = await fetch(`${api}/values/${encodeURIComponent(rng)}`, { headers: auth });
      if (!r.ok) throw new Error("read " + rng + " " + r.status);
      return ((await r.json()) as { values?: string[][] }).values || [];
    };
    const problems: string[] = [];
    const one = (v: string[][], tab: string) => {
      const hits = v.map((x, i) => ({ x, i })).filter(({ x, i }) => i > 0 && NAME_RE.test(String(x[0] || "").trim()));
      if (hits.length !== 1) { problems.push(`${tab}: ${hits.length} rows`); return null; }
      return { row: hits[0].i + 1, vals: hits[0].x };
    };
    const ts = one(await get("'Team Schedule'!A1:I60"), "Team Schedule");
    const tc = one(await get("'Tech Calendars'!A1:B60"), "Tech Calendars");
    const tp = one(await get("'Tech Phones'!A1:D60"), "Tech Phones");
    const as = await get("'App Settings'!A1:B60");
    const spRow = as.findIndex((x) => String(x[0] || "").trim() === "spanish_team");
    let spNew = "";
    if (spRow < 0) problems.push("spanish_team row missing");
    else spNew = String(as[spRow][1] || "").split(",").map((s) => s.trim())
      .filter((s) => s && !NAME_RE.test(s)).join(", ");
    const plan = { teamSchedule: ts, techCalendars: tc, techPhones: tp && { row: tp.row, was: tp.vals[2] },
      spanishTeam: spRow >= 0 ? { row: spRow + 1, was: as[spRow][1], now: spNew } : null };
    if (problems.length || b.dry) return out({ ok: !problems.length, dry: true, problems, plan });
    // values first, then row deletions (bottom-up per tab)
    const w = await fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({
      valueInputOption: "RAW", data: [
        { range: `'Tech Phones'!C${tp!.row}`, values: [["NO"]] },
        { range: `'App Settings'!B${spRow + 1}`, values: [[spNew]] },
      ] }) });
    if (!w.ok) return out({ error: "values " + (await w.text()).slice(0, 200) }, 502);
    const meta = await (await fetch(`${api}?fields=sheets.properties`, { headers: auth })).json() as { sheets: Array<{ properties: { title: string; sheetId: number } }> };
    const sid = (t: string) => (meta.sheets.find((s) => s.properties.title === t) || { properties: { sheetId: -1 } }).properties.sheetId;
    const del = (t: string, row: number) => ({ deleteDimension: { range: { sheetId: sid(t), dimension: "ROWS", startIndex: row - 1, endIndex: row } } });
    const d = await fetch(`${api}:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ requests: [
      del("Team Schedule", ts!.row), del("Tech Calendars", tc!.row)] }) });
    return out({ ok: d.ok, done: plan, error: d.ok ? undefined : (await d.text()).slice(0, 200) }, d.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/onetime-lupita-exit" };
