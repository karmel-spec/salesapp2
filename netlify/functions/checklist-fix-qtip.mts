/**
 * ONE-TIME wording update (Mark 12/2): the handbook's grand cleaning steps
 * moved to 3b and two sentences changed — the checklist's own copies follow.
 * Phase Checklists rows 268 (soundboard, G only) and 271 (Q-tips, F + G);
 * cells are rewritten in place, no row moves. Guarded on the old wording;
 * removed from the repo right after it has run.   POST {key, dry?:true}
 */
import { googleToken, REPORT_SHEET, KEY } from "./_blp-sched-lib.mts";

const TAB = "Phase Checklists";
const OLD_268 = "at your discretion.* You need to find";
const NEW_268 = "at your discretion. The goal is to minimize Q-tip detailing later, as it is time-consuming. As long as you&#x27;re not removing gold paint with the soda blaster, go for it in these hard-to-reach areas!</p><p>You need to find";
const NEW_271_F = "A little plastic cup of cleaner; expect to go through 20–50 Q-tips or more. This step can be time-consuming, so be thorough but not obsessive.";
const NEW_271_G = "<p>Use Q-tips and a little plastic cup of cleaner to detail the plate and bridges in hard-to-reach areas. Go through 20-50 (or more!) Q-tips. This step can be time-consuming, so be thorough but not obsessive. Use very little cleaner around the tuning pins and the strings. If cleaner gets around the tuning pins, it can leak down the pin into the pinblock, and the pins would then have to be replaced.</p>";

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
    const r = await fetch(`${api}/values/${encodeURIComponent(`'${TAB}'!A268:G271`)}`, { headers: auth });
    if (!r.ok) return out({ error: "read " + r.status }, 502);
    const v = ((await r.json()) as { values?: string[][] }).values || [];
    const row = (n: number) => (v[n - 268] || []).map((x) => String(x || ""));
    const r268 = row(268), r271 = row(271);
    const problems: string[] = [];
    const isGrandClean = (x: string[]) => x[0] === "Cabinetry Cleaning and Prep" && x[1] === "work" && x[2] === "grand";
    if (!isGrandClean(r268) || r268[4].indexOf("Clean the soundboard") !== 0) problems.push("row 268 is not the grand soundboard step");
    if (!isGrandClean(r271) || r271[4].indexOf("Detail the plate and bridges with Q-tips") !== 0) problems.push("row 271 is not the grand Q-tip step");
    const g268 = r268[6] || "";
    const done268 = g268.indexOf("minimize Q-tip detailing later") >= 0;
    if (!done268 && g268.split(OLD_268).length !== 2) problems.push("row 268's handbook text does not hold the old soda-blast sentence exactly once");
    const done271 = (r271[5] || "") === NEW_271_F && (r271[6] || "") === NEW_271_G;
    if (!done271 && (r271[6] || "").indexOf("Go through 20-50 (or more!) Q-tips.") < 0) problems.push("row 271's handbook text is not the Q-tip text");
    const data: Array<{ range: string; values: string[][] }> = [];
    if (!done268) data.push({ range: `'${TAB}'!G268`, values: [[g268.replace(OLD_268, NEW_268)]] });
    if (!done271) data.push({ range: `'${TAB}'!F271:G271`, values: [[NEW_271_F, NEW_271_G]] });
    if (problems.length || b.dry || !data.length) return out({ ok: !problems.length, dry: true, problems, already: { row268: done268, row271: done271 }, wouldWrite: data.map((d) => ({ range: d.range, preview: d.values[0].map((x) => x.slice(0, 160) + (x.length > 160 ? "…" : "")) })) });
    const w = await fetch(`${api}/values:batchUpdate`, { method: "POST", headers: auth, body: JSON.stringify({ valueInputOption: "RAW", data }) });
    return out({ ok: w.ok, wrote: w.ok ? data.map((d) => d.range) : null, error: w.ok ? undefined : (await w.text()).slice(0, 200) }, w.ok ? 200 : 502);
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 200) }, 500);
  }
};

export const config = { path: "/.netlify/functions/checklist-fix-qtip" };
