/**
 * ONE-TIME wording update (Mark 12/2, his own handbook edits to Section 1):
 * Phase Checklists upright CAP rows 3, 5, 6, 9, 17 follow steps 2, 4, 5, 8, 17;
 * the Buffing Basics video moves from the trap work step (row 9) to the plate
 * screws / action holders step (row 17), as in the handbook. Guarded on the
 * current wording; removed from the repo right after its run.
 * POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const TAB = "Phase Checklists";
const VIDEO = "rGrK3P8fWG0@7|Buffing Basics";
const G: Record<number, string> = {
  "3": "<p>Designate a labeled piano box (brand and serial number) and disassemble piano. Put all cabinetry together on one shelf with foam protection in between each component. Make sure to label the cabinetry shelf in its correct space on the whiteboard and in the app. Every screw goes in a labeled baggie with brand, serial number and where that/those screw/s go. Baggies, cheek blocks and anything else that will fit go in the piano box. Put keys in a labeled piano box. Put action on a shelf. (For your first time removing a spinet action, ask for help.) Leave action screws in a labeled baggie in the box.</p>",
  "5": "<p>Remove all visual metal hardware (except for 5&#x27; continuous hinge, if there is one). Put it all in a gallon ziplock, label it with the piano&#x27;s brand &amp; serial number. This always includes pedals, lock, lock striker plate, and escutcheon (metal key hole). This sometimes also includes some small hinges, pedal trim, knobs. Once you have removed the pedals on step 8, place the labeled bag in a plastic box at Korban&#x27;s buffing desk upstairs — one box per piano. Label the box with the piano&#x27;s brand &amp; serial number using a dry-erase marker (NOT a Sharpie).</p>",
  "6": "<p>Take “tech” before pics, upload them to the “tech” folder in the google drive folder named for this piano&#x27;s brand and serial number. Ask the shop manager if you need instructions on how to upload the pics. Particularly take pics of felt configurations under and through the strings, since those will be removed later.</p>",
  "9": "<p>Clean trap work: (Make sure to keep everything organized and labeled so you can put it back together exactly the same. You may want to use a small piece of cardboard for certain screw set configurations.) Take pictures, upload to this piano&#x27;s tech folder.) Take the bottom board outside and sodablast. Remove the pedals and add them to the hardware bag from step 4. Replace felt / leather and lubricate. Use the planer or vacuum sander to clean the bottom board. Glue/repair cracks if necessary. Replace the bottom panel altogether if cracks are bad enough. Clean pedal rods and replace needed felt. Once finished and put back together, take trapwork upstairs with cabinetry.</p>",
  "17": "<p>Plate screws, bolts and capo bar: Korban buffs all of these. Leave the plate screws and bolts in the cardboard plate map and put the map on the piano&#x27;s cabinetry shelf. Label the capo bar and its screws and add them to the same piano&#x27;s plastic box at Korban&#x27;s buffing desk upstairs. Buff the action holders and their knobs, if needed.</p>"
};
const F9 = "Keep everything organized, labeled and photographed so it goes back exactly the same. Pedals go in the hardware bag for Korban's box.";
const F17 = "Screws & bolts stay in the cardboard plate map on the cabinetry shelf. Label the capo bar and its screws and add them to the piano's plastic box at Korban's buffing desk upstairs. Buff the action holders if needed.";
// row → [instruction it must have, text its current handbook cell must contain]
const OLD: Record<number, [string, string]> = {
  3: ["Piano box, labels & disassembly", "correct space on the whiteboard. Every screw"],
  5: ["Remove all visual metal hardware", "plastic box up at"],
  6: ["TECH before pics", "Ask the shop manager for instructions"],
  9: ["Clean trap work", "Korban buffs the pedals"],
  17: ["Plate screws, bolts & capo bar go to Korban", "the same box as the hardware bag from step 4"],
};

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
    const r = await fetch(`${api}/values/${encodeURIComponent(`'${TAB}'!A1:J20`)}`, { headers: auth });
    if (!r.ok) throw new Error("read " + r.status);
    const all = (((await r.json()) as { values?: string[][] }).values || []);
    const row = (n: number) => { const v = (all[n - 1] || []).map((x) => String(x || "")); while (v.length < 10) v.push(""); return v; };
    const problems: string[] = [];
    const data: Array<{ range: string; values: string[][] }> = [];
    for (const k of Object.keys(OLD)) {
      const n = Number(k), x = row(n);
      if (x[0] !== "CAP" || x[1] !== "work" || x[2] !== "upright" || !x[4].startsWith(OLD[n][0])) { problems.push(`row ${n} is not the expected upright CAP step`); continue; }
      const wantF = n === 9 ? F9 : n === 17 ? F17 : x[5];
      const wantH = n === 9 ? "" : n === 17 ? VIDEO : x[7];
      if (x[5] === wantF && x[6] === G[n] && x[7] === wantH) continue;
      if (x[6] !== G[n] && !x[6].includes(OLD[n][1])) { problems.push(`row ${n} handbook text is not the expected old wording`); continue; }
      data.push({ range: `'${TAB}'!F${n}:H${n}`, values: [[wantF, G[n], wantH]] });
    }
    if (problems.length || b.dry || !data.length) return out({ ok: !problems.length, dry: true, problems, wouldWrite: data.map((d) => d.range) });
    const w = await fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ valueInputOption: "RAW", data }) });
    return out({ ok: w.ok, wrote: w.ok ? data.map((d) => d.range) : null, error: w.ok ? undefined : (await w.text()).slice(0, 200) }, w.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/checklist-fix-section1-wording" };
