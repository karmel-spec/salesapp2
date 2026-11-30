/**
 * ONE-TIME seed (Mark 11/30): DHRT mini-QC lines for trapwork (all, grand,
 * upright) and grand dampers, from the handbook's 15. QC Checklist (pedals,
 * dampers) plus three lines Mark approved. Written at the BOTTOM of the Phase
 * Checklists tab (rows 304-312) so no saved check-off moves; column J = 200
 * displays them after the grand Regulation line and before Records (201).
 * Guarded (expected neighbours, not already there) and removed from the repo
 * right after it has run.
 *   POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const TAB = "Phase Checklists";
const ROWS: string[][] = [
  ["all", "Trapwork", "Pedals squeak-free — work each pedal many times fast, medium and as slow as possible; no squeaks, knocks or noise (Hailun grands: sustain pedal bushing changed)"],
  ["all", "Trapwork", "Slight lost motion in every pedal; trapwork connection rods lubricated at both ends with Teflon powder"],
  ["all", "Trapwork", "Pedals parallel, even in height, evenly spaced and centered in their slots; no side-to-side play when wiggled"],
  ["grand", "Trapwork", "Shift pedal — at full travel no hammer strikes its neighbor or sits too close; stop screw on the treble cheek block set"],
  ["grand", "Trapwork", "Sostenuto — blade misses every tab at rest; with the sustain held, engaging the sostenuto catches every tab; pumping the sustain while holding the sostenuto catches none"],
  ["upright", "Trapwork", "Soft pedal moves the hammer rail evenly and it returns fully to rest; the middle pedal (practice rail or bass sustain) works and returns"],
  ["grand", "Dampers", "With the sustain held, run a fingernail along the strings of each section, then release the sustain as slowly as possible — every note stops cleanly"],
  ["grand", "Dampers", "Damper heads straight, level and evenly spaced over their strings; each one seats fully and drops freely in the guide rail without sticking"],
  ["grand", "Dampers", "The sustain pedal lifts all dampers together; played from the keys, dampers start lifting about halfway through the key's dip"],
];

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
    const r = await fetch(`${api}/values/${encodeURIComponent(`'${TAB}'!A1:J800`)}`, { headers: auth });
    if (!r.ok) return out({ error: "read " + r.status }, 502);
    const v = ((await r.json()) as { values?: string[][] }).values || [];
    const cell = (row: number, col: number) => String((v[row - 1] || [])[col] || "").trim();
    const last = v.length;
    const problems: string[] = [];
    const texts = new Set(ROWS.map((x) => x[2]));
    if (v.some((x) => texts.has(String(x[4] || "").trim()))) problems.push("already seeded");
    if (cell(1, 0) !== "Phase") problems.push("row 1 is not the header");
    if (cell(200, 0) !== "DHRT" || cell(200, 1) !== "qc" || cell(200, 2) !== "grand" || cell(200, 4).indexOf("Dip 10 mm") !== 0) problems.push("row 200 is not the DHRT grand Regulation qc line");
    if (cell(201, 0) !== "DHRT" || cell(201, 1) !== "qc" || cell(201, 3) !== "Records") problems.push("row 201 is not the DHRT qc Records line");
    if (last !== 303) problems.push("tab ends at row " + last + ", expected 303");
    const first = last + 1, lastNew = first + ROWS.length - 1;
    const rows = ROWS.map(([variant, section, text]) => ["DHRT", "qc", variant, section, text, "", "", "", "", "200"]);
    if (problems.length || b.dry) return out({ ok: !problems.length, dry: true, problems, lastRow: last, wouldWriteRows: [first, lastNew], rows });
    const put = () => fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({
      valueInputOption: "RAW", data: [{ range: `'${TAB}'!A${first}:J${lastNew}`, values: rows }] }) });
    let w = await put(), txt = w.ok ? "" : await w.text();
    if (!w.ok && /exceeds grid limits/i.test(txt)) {
      const meta = await (await fetch(`${api}?fields=sheets.properties`, { headers: auth })).json() as { sheets: Array<{ properties: { title: string; sheetId: number } }> };
      const sid = (meta.sheets.find((s) => s.properties.title === TAB) || { properties: { sheetId: -1 } }).properties.sheetId;
      if (sid < 0) return out({ error: "tab not found" }, 502);
      const g = await fetch(`${api}:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ requests: [{ appendDimension: { sheetId: sid, dimension: "ROWS", length: 20 } }] }) });
      if (!g.ok) return out({ error: "grow " + g.status }, 502);
      w = await put(); txt = w.ok ? "" : await w.text();
    }
    return out({ ok: w.ok, wroteRows: w.ok ? [first, lastNew] : null, error: w.ok ? undefined : txt.slice(0, 200) }, w.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/checklist-seed-dhrt-qc" };
