/**
 * ONE-TIME wording update (Mark 12/2): the grand CAP blow-out step (Phase
 * Checklists row 30) drops the old "check for soundboard decal" text — the
 * Decals step (row 302) covers it, matching the handbook's new step 12 — and
 * the CAP mini-QC decal line (row 303) reads right on pianos with no decal.
 * Cells rewritten in place, no row moves. Guarded on the current wording;
 * removed from the repo right after it has run.   POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const TAB = "Phase Checklists";
const R30 = ["Blow out the piano", "Outside with compressed air, if possible.", "<p>Take the piano outside and blow out with compressed air, if possible.</p>"];
const R303 = "If there are decals, each one has 3 pictures in the piano's Drive folder: ruler on the width, ruler on the height, and one with no ruler";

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
    const get = async (range: string) => {
      const r = await fetch(`${api}/values/${encodeURIComponent(`'${TAB}'!${range}`)}`, { headers: auth });
      if (!r.ok) throw new Error("read " + r.status);
      return (((await r.json()) as { values?: string[][] }).values || [])[0]?.map((x) => String(x || "")) || [];
    };
    const r30 = await get("A30:G30"), r303 = await get("A303:E303");
    const problems: string[] = [];
    if (r30[0] !== "CAP" || r30[1] !== "work" || r30[2] !== "grand" || r30[3] !== "Cleaning") problems.push("row 30 is not the grand CAP cleaning step");
    const done30 = r30[4] === R30[0] && r30[5] === R30[1] && r30[6] === R30[2];
    if (!done30 && r30[4] !== "Blow out — check for soundboard decal") problems.push("row 30 instruction is not the old blow-out/decal wording");
    if (r303[0] !== "CAP" || r303[1] !== "qc" || r303[2] !== "all" || r303[3] !== "Decals") problems.push("row 303 is not the CAP mini-QC decal line");
    const done303 = r303[4] === R303;
    if (!done303 && r303[4].indexOf("Every decal has 3 pictures") !== 0) problems.push("row 303 is not the 11/24 wording");
    const data: Array<{ range: string; values: string[][] }> = [];
    if (!done30) data.push({ range: `'${TAB}'!E30:G30`, values: [R30] });
    if (!done303) data.push({ range: `'${TAB}'!E303`, values: [[R303]] });
    if (problems.length || b.dry || !data.length) return out({ ok: !problems.length, dry: true, problems, already: { row30: done30, row303: done303 }, wouldWrite: data });
    const w = await fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ valueInputOption: "RAW", data }) });
    return out({ ok: w.ok, wrote: w.ok ? data.map((d) => d.range) : null, error: w.ok ? undefined : (await w.text()).slice(0, 200) }, w.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/checklist-fix-cap-decal-wording" };
