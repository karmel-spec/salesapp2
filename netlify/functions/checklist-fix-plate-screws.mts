/**
 * ONE-TIME wording update (Mark 12/2): Korban buffs all plate screws, bolts and
 * capo bars (Hardware Queue). The CAP "polish plate screws" steps — Phase
 * Checklists row 17 (upright) and 35 (grand) — follow the handbook's new
 * Section 1 step 17 / Section 2 step 19. E–G rewritten in place (H, the
 * video, untouched), no row moves. Guarded on the old wording; removed from the
 * repo right after it has run.   POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const TAB = "Phase Checklists";
const R17 = [
  "Plate screws, bolts & capo bar go to Korban",
  "Screws & bolts stay in the cardboard plate map on the cabinetry shelf. Capo bar and its screws: bag, label, and put them in a plastic box at Korban's buffing desk upstairs (dry-erase marker, NOT a Sharpie). Buff the action holders yourself if needed.",
  "<p>Plate screws, bolts and capo bar: Korban buffs all of these. Leave the plate screws and bolts in the cardboard plate map and put the map on the piano’s cabinetry shelf — Korban picks it up there. Bag and label the capo bar and its screws and place them in a plastic box up at Korban’s buffing desk upstairs. Label the box with a dry-erase marker (NOT a Sharpie). Buff the action holders and their knobs yourself, if needed.</p>",
];
const R35 = [
  "Plate screws & bolts go to Korban",
  "Screws & bolts stay in the cardboard plate map on the cabinetry shelf — Korban picks them up there. Buff the action holders yourself if needed.",
  "<p>Plate screws and bolts: Korban buffs these. Leave them in the cardboard plate map and put the map on the piano’s cabinetry shelf — Korban picks it up there. Buff the action holders and their knobs yourself, if needed.</p>",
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
    const get = async (range: string) => {
      const r = await fetch(`${api}/values/${encodeURIComponent(`'${TAB}'!${range}`)}`, { headers: auth });
      if (!r.ok) throw new Error("read " + r.status);
      return (((await r.json()) as { values?: string[][] }).values || [])[0]?.map((x) => String(x || "")) || [];
    };
    const r17 = await get("A17:G17"), r35 = await get("A35:G35");
    const problems: string[] = [];
    if (r17[0] !== "CAP" || r17[1] !== "work" || r17[2] !== "upright" || r17[3] !== "Metal") problems.push("row 17 is not the upright CAP Metal step");
    if (r35[0] !== "CAP" || r35[1] !== "work" || r35[2] !== "grand" || r35[3] !== "Metal") problems.push("row 35 is not the grand CAP Metal step");
    const done17 = r17[4] === R17[0] && r17[5] === R17[1] && r17[6] === R17[2];
    const done35 = r35[4] === R35[0] && r35[5] === R35[1] && r35[6] === R35[2];
    if (!done17 && r17[4] !== "Polish plate screws & capo bar") problems.push("row 17 instruction is not the old wording");
    if (!done35 && r35[4] !== "Polish plate screws & bolts") problems.push("row 35 instruction is not the old wording");
    const data: Array<{ range: string; values: string[][] }> = [];
    if (!done17) data.push({ range: `'${TAB}'!E17:G17`, values: [R17] });
    if (!done35) data.push({ range: `'${TAB}'!E35:G35`, values: [R35] });
    if (problems.length || b.dry || !data.length) return out({ ok: !problems.length, dry: true, problems, already: { row17: done17, row35: done35 }, wouldWrite: data.map((d) => d.range) });
    const w = await fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ valueInputOption: "RAW", data }) });
    return out({ ok: w.ok, wrote: w.ok ? data.map((d) => d.range) : null, error: w.ok ? undefined : (await w.text()).slice(0, 200) }, w.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/checklist-fix-plate-screws" };
