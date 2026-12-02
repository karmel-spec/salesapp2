/**
 * ONE-TIME wording update (Mark 12/2): upright rebuild hardware goes to ONE
 * plastic box per piano at Korban's buffing desk (handbook Section 1 steps 4,
 * 8 and 17). Phase Checklists rows 5, 9, 17 (F–G) follow; the CAP mini-QC
 * hardware line (row 39) becomes grand-only and an upright line is added at
 * the BOTTOM (row 313, shown after row 39); the refurb pedal steps (252, 273)
 * get the "buff if extremely tarnished" note + the Buffing Basics video.
 * Guarded on the current wording; removed from the repo right after its run.
 * POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const TAB = "Phase Checklists";
const VIDEO = "rGrK3P8fWG0@7|Buffing Basics";
const PEDAL_NOTE = "If they're extremely tarnished, buff them.";
const F5 = "Keep the 5′ continuous hinge. The labeled bag goes in the piano's plastic box at Korban's buffing desk upstairs — one box per piano, brand & serial in dry-erase marker (NOT a Sharpie).";
const G5 = "<p>Remove all visual metal hardware (except for 5&#x27; continuous hinge, if there is one). Put it all in a gallon ziplock, label it with the piano&#x27;s brand &amp; serial number. This always includes pedals, lock, lock striker plate, and escutcheon (metal key hole). This sometimes also includes some small hinges, pedal trim, knobs. Once you have removed the pedals on step 8, place the labeled bag in a plastic box up at Korban&#x27;s buffing desk upstairs — one box per piano. Label the box with the piano&#x27;s brand &amp; serial number using a dry-erase marker (NOT a Sharpie).</p>";
const F9 = "Keep everything organized, labeled and photographed so it goes back exactly the same. Pedals go in the hardware bag for Korban; buff the trapwork screws and metal yourself.";
const G9 = "<p>Clean trap work: (Make sure to keep everything organized and labeled so you can put it back together exactly the same. Take pictures, upload to this piano&#x27;s google album.) Take the bottom board outside and sodablast. Remove the pedals and add them to the hardware bag from step 4 — Korban buffs the pedals. Sand / buff each individual piece. Buff all screws and metal yourself — the very small trapwork screws don&#x27;t go to Korban. Replace felt / leather and lubricate. Use the planer or vacuum sander to clean the board. Glue/repair cracks if necessary. Replace the bottom panel altogether if cracks are bad enough. Clean pedal rods and replace needed felt. Once finished and put back together, take trapwork upstairs with cabinetry.</p>";
const F17 = "Screws & bolts stay in the cardboard plate map on the cabinetry shelf. Capo bar and its screws: bag, label, and add them to the piano's plastic box at Korban's buffing desk upstairs (the same box as the hardware bag). Buff the action holders yourself if needed.";
const G17 = "<p>Plate screws, bolts and capo bar: Korban buffs all of these. Leave the plate screws and bolts in the cardboard plate map and put the map on the piano’s cabinetry shelf — Korban picks it up there. Bag and label the capo bar and its screws and add them to the piano’s plastic box at Korban’s buffing desk upstairs (the same box as the hardware bag from step 4). Buff the action holders and their knobs yourself, if needed.</p>";
const R313 = ["CAP", "qc", "upright", "Hardware", "Hardware bag complete (pedals, lock, striker, escutcheon) and in the piano's labeled box at Korban's buffing desk", "", "", "", "", "39"];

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
    const r = await fetch(`${api}/values/${encodeURIComponent(`'${TAB}'!A1:J320`)}`, { headers: auth });
    if (!r.ok) throw new Error("read " + r.status);
    const all = (((await r.json()) as { values?: string[][] }).values || []);
    const row = (n: number) => { const v = (all[n - 1] || []).map((x) => String(x || "")); while (v.length < 10) v.push(""); return v; };
    const problems: string[] = [];
    const data: Array<{ range: string; values: string[][] }> = [];
    const is = (n: number, a: string, k: string, v: string, e: string) => { const x = row(n); return x[0] === a && x[1] === k && x[2] === v && x[4] === e; };
    const put = (n: number, cols: string, cur: string[], want: string[], oldOk: boolean) => {
      if (cur.join("\u0001") === want.join("\u0001")) return;
      if (!oldOk) { problems.push(`row ${n} ${cols} is not the expected old wording`); return; }
      data.push({ range: `'${TAB}'!${cols.replace(/([A-Z])/g, `$1${n}`)}`, values: [want] });
    };
    if (!is(5, "CAP", "work", "upright", "Remove all visual metal hardware")) problems.push("row 5 is not the upright hardware step");
    else put(5, "F:G", row(5).slice(5, 7), [F5, G5], row(5)[5].includes("replating room"));
    if (!is(9, "CAP", "work", "upright", "Clean trap work")) problems.push("row 9 is not the upright trap work step");
    else put(9, "F:G", row(9).slice(5, 7), [F9, G9], row(9)[6].includes("put in a bag for replating"));
    if (!is(17, "CAP", "work", "upright", "Plate screws, bolts & capo bar go to Korban")) problems.push("row 17 is not the upright plate-screw step");
    else put(17, "F:G", row(17).slice(5, 7), [F17, G17], row(17)[6].includes("place them in a plastic box"));
    const r39 = row(39);
    if (r39[0] !== "CAP" || r39[1] !== "qc" || r39[3] !== "Hardware" || !r39[4].startsWith("Replating ziplock complete")) problems.push("row 39 is not the mini-QC hardware line");
    else put(39, "C", [r39[2]], ["grand"], r39[2] === "all");
    const r313 = row(313);
    if (r313.join("\u0001") !== R313.join("\u0001")) {
      if (r313.some((x) => x) || !row(312)[0] || all.length > 312) problems.push("row 313 is not the first free row");
      else data.push({ range: `'${TAB}'!A313:J313`, values: [R313] });
    }
    for (const n of [252, 273]) {
      const x = row(n);
      if (x[0] !== "Cabinetry Cleaning and Prep" || x[4] !== "Clean and polish pedals with Brite Boy") { problems.push(`row ${n} is not the refurb pedal step`); continue; }
      put(n, "F", [x[5]], [PEDAL_NOTE], x[5] === "");
      put(n, "H", [x[7]], [VIDEO], x[7] === "");
    }
    if (problems.length || b.dry || !data.length) return out({ ok: !problems.length, dry: true, problems, wouldWrite: data.map((d) => d.range) });
    const w = await fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ valueInputOption: "RAW", data }) });
    return out({ ok: w.ok, wrote: w.ok ? data.map((d) => d.range) : null, error: w.ok ? undefined : (await w.text()).slice(0, 200) }, w.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/checklist-fix-hardware-box" };
