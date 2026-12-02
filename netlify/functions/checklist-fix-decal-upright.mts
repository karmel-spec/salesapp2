/**
 * ONE-TIME wording update (Mark 12/2): the upright CAP decal step (Phase
 * Checklists row 301) follows the handbook's new Section 1 step 14 — "It's
 * very uncommon, but check for decals on the soundboard and pinblock…". The
 * grand row 302 and the mini-QC row 303 are unchanged. Cells E–G rewritten in
 * place, no row moves. Guarded on the row's current wording; removed from the
 * repo right after it has run.   POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const TAB = "Phase Checklists";
const E = "Check for decals on the soundboard and pinblock (very uncommon)";
const F = "If you find one: three pictures — one with a ruler showing the width, one with a ruler showing the height, and one with no ruler.";
const G = "<p>It’s very uncommon, but check for decals on the soundboard and pinblock. If you find one, measure it and take three pictures: one with a ruler showing the width, one with a ruler showing the height, and one with no ruler. Upload them to the “tech” folder in the piano’s Google Drive folder so a new decal can be ordered.</p>";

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
    const r = await fetch(`${api}/values/${encodeURIComponent(`'${TAB}'!A301:J302`)}`, { headers: auth });
    if (!r.ok) return out({ error: "read " + r.status }, 502);
    const v = ((await r.json()) as { values?: string[][] }).values || [];
    const r301 = (v[0] || []).map((x) => String(x || "")), r302 = (v[1] || []).map((x) => String(x || ""));
    const problems: string[] = [];
    if (r301[0] !== "CAP" || r301[1] !== "work" || r301[2] !== "upright" || r301[3] !== "Decals" || r301[9] !== "15") problems.push("row 301 is not the upright CAP decal step");
    if (r302[0] !== "CAP" || r302[2] !== "grand" || r302[3] !== "Decals") problems.push("row 302 is not the grand CAP decal step");
    const done = r301[4] === E && r301[5] === F && r301[6] === G;
    if (!done && r301[4] !== "Measure and take pictures of any decals") problems.push("row 301 instruction is not the 11/24 wording");
    if (problems.length || b.dry || done) return out({ ok: !problems.length, dry: true, problems, already: done, wouldWrite: { range: `'${TAB}'!E301:G301`, E, F, G } });
    const w = await fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ valueInputOption: "RAW", data: [{ range: `'${TAB}'!E301:G301`, values: [[E, F, G]] }] }) });
    return out({ ok: w.ok, wrote: w.ok ? `'${TAB}'!E301:G301` : null, error: w.ok ? undefined : (await w.text()).slice(0, 200) }, w.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/checklist-fix-decal-upright" };
