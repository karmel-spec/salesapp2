/**
 * Keytop follow-up for the next morning (Mark 12/3).
 *
 * When a keytop tech sends the weekly report with a piano marked DONE whose
 * card does not say Keytops: Done yet (they gave a reason and continued), the
 * Shop App leaves the list here. The Store Map reads it at that tech's next
 * day clock-in, reminds them to take the keytop photo and mark the keytops
 * done, and clears it — one reminder, the next morning.
 *
 *   GET  ?key&tech=<name>                 → {ok, day, items:[{serial,label,reason}]}
 *   POST {key, op:"set", tech, day, items} → replaces that tech's list (empty list clears)
 *   POST {key, op:"clear", tech}           → clears it
 *
 * Nothing here writes to a sheet, a card or a phone.
 */
import { getStore } from "@netlify/blobs";

const ALLOW = [
  "https://blpshop.netlify.app", "http://localhost:4180", "http://127.0.0.1:4180", "http://localhost:8650",
  "https://blpstoremap.netlify.app", "http://localhost:8641", "http://127.0.0.1:8641",
];
const who = (n: unknown) => String(n || "").trim().toLowerCase().split(/\s+/)[0].replace(/[^a-z]/g, "").slice(0, 30);

export default async (req: Request) => {
  const origin = req.headers.get("origin") || "";
  const headers = {
    "access-control-allow-origin": ALLOW.includes(origin) ? origin : ALLOW[0],
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "content-type": "application/json", "cache-control": "no-store",
  };
  const out = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers });
  if (req.method === "OPTIONS") return new Response("", { headers });
  const appKey = process.env.BLP_APP_ACCESS_KEY || "";
  const store = getStore({ name: "keytop-reminders", consistency: "strong" });   // strong: the set must be readable at once
  try {
    if (req.method === "GET") {
      const u = new URL(req.url);
      if ((u.searchParams.get("key") || "") !== appKey) return out({ error: "unauthorized" }, 401);
      const t = who(u.searchParams.get("tech"));
      if (!t) return out({ error: "tech required" }, 400);
      const v = (await store.get(t, { type: "json" })) as { day?: string; items?: unknown[] } | null;
      return out({ ok: true, day: (v && v.day) || "", items: (v && Array.isArray(v.items) ? v.items : []) });
    }
    if (req.method !== "POST") return out({ error: "GET or POST" }, 405);
    let b: Record<string, unknown> = {};
    try { b = JSON.parse(await req.text()); } catch { return out({ error: "bad json" }, 400); }
    if (String(b.key || "") !== appKey) return out({ error: "unauthorized" }, 401);
    const t = who(b.tech);
    if (!t) return out({ error: "tech required" }, 400);
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map((x) => {
      const o = (x || {}) as Record<string, unknown>;
      return { serial: String(o.serial || "").trim().slice(0, 30), label: String(o.label || "").trim().slice(0, 80), reason: String(o.reason || "").trim().slice(0, 200) };
    }).filter((x) => x.serial);
    if (b.op === "clear" || (b.op === "set" && !items.length)) { await store.delete(t); return out({ ok: true, cleared: true }); }
    if (b.op !== "set") return out({ error: "op must be set or clear" }, 400);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(b.day || "")) ? String(b.day) : new Date().toISOString().slice(0, 10);
    await store.setJSON(t, { day, items, at: new Date().toISOString() });
    return out({ ok: true, saved: items.length });
  } catch (e) {
    return out({ error: String((e as Error).message || e).slice(0, 160) }, 500);
  }
};

export const config = { path: "/.netlify/functions/keytop-reminder" };
