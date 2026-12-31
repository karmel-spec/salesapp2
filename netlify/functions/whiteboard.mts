/**
 * Shop whiteboard — the wall board's digital twin, shared by the tech app
 * and the Shop Manager. Three columns (Parts / Supplies / Tools) of
 * ordering requests on the report sheet's "Whiteboard" tab:
 * Column | Item | Note | Added by | Added | Arrived | Arrived at/by | Ordered | Ordered at/by | Removed at/by.
 * Lifecycle: requested → Ordered (waiting area) → Arrived.
 *
 *   GET  →                                     {rows:[…], fetchedAt}
 *   POST {action:"add", column, item, note?, by}
 *   POST {action:"ordered", row, on, by}       mark ordered / un-mark
 *   POST {action:"arrived", row, on, by}       mark arrived ("done" = alias)
 *   POST {action:"note", row, note, by}        edit an item's note
 *   POST {action:"remove", row, item, on?, by} take a request off the board (Alex 10/13,
 *                                              101326martin02) — a stamp in column J, not a
 *                                              deleted row, so it can be undone with on:false
 *   POST {action:"edit", row, was, item, column, note, by}
 *                                              change a request (Mark 12/31). `was` = the item text
 *                                              the person saw; column M keeps who changed it and
 *                                              what it said before
 *
 * Arrived also stamps column K with the exact time (cleared when un-marked);
 * whiteboard-arrived-cron texts the person who added the request once it has
 * stayed Arrived for 15 minutes, and records that in column L (Walter 10/14).
 *
 * Auth: verified Google ID token (shop/map client; company, admin, or
 * technician *.blp@gmail accounts) or BLP_APP_ACCESS_KEY.
 */
import * as crypto from "node:crypto";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("whiteboard");

const SHEET_ID = "11RoeVRETag5rZYX6_tEH-rf6x8JL0JeZU0P5AT0WI-I";  // report sheet
const TAB = "Whiteboard";
const COLUMNS = ["Parts", "Supplies", "Tools"];
const ALLOW = [
  "https://blpshop.netlify.app",
  "http://localhost:4180",
  "http://127.0.0.1:4180",
  // the Store Map hosts the whiteboard for technicians now
  "https://blpstoremap.netlify.app",
  "http://localhost:8641",
  "http://127.0.0.1:8641",
];
const SHOP_GOOGLE_CLIENT_ID = "118454775893-17u7t3glh8eu4kffhe7b42jl71apre4f.apps.googleusercontent.com";
const MAP_GOOGLE_CLIENT_ID = "110628682621-v65mkaoanv87sp75ggdfcrglfr7bkr8p.apps.googleusercontent.com";
const ADMIN_DOMAIN = "brighamlarsonpianos.com";
const ADMIN_EMAILS = ["brighamlarson@gmail.com", "brighamlarsonpianos@gmail.com", "pianoshop.blp@gmail.com"];

async function verifyGoogle(idToken: string): Promise<string | null> {
  if (!idToken) return null;
  const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken));
  if (!r.ok) return null;
  const info = (await r.json()) as Record<string, string>;
  if (info.aud !== SHOP_GOOGLE_CLIENT_ID && info.aud !== MAP_GOOGLE_CLIENT_ID) return null;
  if (String(info.email_verified) !== "true") return null;
  const email = String(info.email || "").toLowerCase();
  if (email.endsWith("@" + ADMIN_DOMAIN) || /\.blp@gmail\.com$/.test(email) || ADMIN_EMAILS.includes(email)) return email;
  return null;
}

let tokenCache: { token: string; exp: number } | null = null;
async function googleToken(): Promise<string> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "";
  const key = (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!email || !key) throw new Error("Google service account env not set");
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.exp > now + 60) return tokenCache.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT" });
  const claims = b64({
    iss: email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  });
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`,
    }),
  });
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status})`);
  const json = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: json.access_token, exp: now + json.expires_in };
  return json.access_token;
}

async function sheets(path: string, init?: RequestInit): Promise<any> {
  const token = await googleToken();
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init?.headers },
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json?.error?.message || `HTTP ${res.status}`);
  return json;
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": ALLOW.includes(origin) ? origin : ALLOW[0],
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "content-type, authorization",
    "Vary": "Origin",
  };
}

export default async (req: Request) => {
  const origin = req.headers.get("origin") || "";
  const base = corsHeaders(origin);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: base });
  const headers = { ...base, "content-type": "application/json" };
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), { status, headers });

  try {
    const appKey = process.env.BLP_APP_ACCESS_KEY || "";
    const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const googleUser = bearer ? await verifyGoogle(bearer) : null;
    const teamPw = (k: string) => String(k || "").trim().toLowerCase() === "pianoman";  // TEMPORARY bypass while Google sign-in is stabilized
    const authed = (key: string) => !!googleUser || (!!appKey && key === appKey) || teamPw(key);

    if (req.method === "GET") {
      const key = new URL(req.url).searchParams.get("key") || "";
      if (!authed(key)) return fail(401, "shop password required");
      const out = await sheets(`/values/${encodeURIComponent(`'${TAB}'!A2:J2000`)}?majorDimension=ROWS`);
      const rows = ((out.values as string[][]) || []).map((r, i) => ({
        row: i + 2,
        column: (r[0] || "").trim(), item: (r[1] || "").trim(), note: (r[2] || "").trim(),
        by: (r[3] || "").trim(), added: (r[4] || "").trim(),
        arrived: (r[5] || "").trim() === "TRUE", arrivedAt: (r[6] || "").trim(),
        ordered: (r[7] || "").trim() === "TRUE", orderedAt: (r[8] || "").trim(),
        removed: (r[9] || "").trim(),
      })).filter((x) => x.item && !x.removed);
      return new Response(JSON.stringify({ rows, fetchedAt: new Date().toISOString() }), { headers });
    }

    if (req.method === "POST") {
      const body = (await req.json()) as {
        key?: string; action?: string; column?: string; item?: string;
        note?: string; row?: number; on?: boolean; by?: string; was?: string;
      };
      if (!authed(body.key || "")) return fail(401, "shop password required");
      const who = String(body.by || "").trim().slice(0, 40) || googleUser || "Team";
      const stamp = new Date().toLocaleDateString("en-US", { timeZone: "America/Denver" }) + " · " + who;

      if (body.action === "add") {
        const column = COLUMNS.find((c) => c.toLowerCase() === String(body.column || "").trim().toLowerCase());
        const item = String(body.item || "").trim().slice(0, 200);
        if (!column || !item) return fail(400, "column and item required");
        const today = new Date().toLocaleDateString("en-US", { timeZone: "America/Denver" });
        await sheets(
          `/values/${encodeURIComponent(`'${TAB}'!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
          { method: "POST", body: JSON.stringify({ values: [[column, item, String(body.note || "").slice(0, 200), who, today, "FALSE", "", "FALSE", ""]] }) }
        );
        return new Response(JSON.stringify({ ok: true }), { headers });
      }
      if (body.action === "remove") {
        const row = Math.floor(Number(body.row || 0));
        if (row < 2 || row > 5000) return fail(400, "bad row");
        // the row must still hold the item the person saw — rows never move, but be sure
        const cur = await sheets(`/values/${encodeURIComponent(`'${TAB}'!B${row}`)}`);
        const now = String(cur.values?.[0]?.[0] || "").trim();
        if (body.item && now !== String(body.item).trim()) return fail(409, "that row changed — refresh the board");
        await sheets(`/values/${encodeURIComponent(`'${TAB}'!J${row}`)}?valueInputOption=RAW`,
          { method: "PUT", body: JSON.stringify({ values: [[body.on === false ? "" : stamp]] }) });
        return new Response(JSON.stringify({ ok: true }), { headers });
      }
      if (body.action === "edit") {
        const row = Math.floor(Number(body.row || 0));
        if (row < 2 || row > 5000) return fail(400, "bad row");
        const column = COLUMNS.find((c) => c.toLowerCase() === String(body.column || "").trim().toLowerCase());
        const item = String(body.item || "").trim().slice(0, 200);
        if (!column || !item) return fail(400, "column and item required");
        const note = String(body.note || "").trim().slice(0, 200);
        const cur = await sheets(`/values/${encodeURIComponent(`'${TAB}'!A${row}:J${row}`)}`);
        const old = (cur.values?.[0] || []).map((x: unknown) => String(x ?? "").trim()) as string[];
        if (!old[1] || old[1] !== String(body.was || "").trim() || old[9]) return fail(409, "that request changed — refresh the board and try again");
        const before = [old[0], old[1], old[2]].filter(Boolean).join(" | ");
        await sheets(`/values:batchUpdate`, {
          method: "POST",
          body: JSON.stringify({ valueInputOption: "RAW", data: [
            { range: `'${TAB}'!A${row}:C${row}`, values: [[column, item, note]] },
            { range: `'${TAB}'!M1`, values: [["Edited"]] },
            { range: `'${TAB}'!M${row}`, values: [[`${stamp} · was: ${before}`]] },
          ] }),
        });
        return new Response(JSON.stringify({ ok: true }), { headers });
      }
      if (["done", "arrived", "ordered", "note"].includes(body.action || "")) {
        const row = Math.floor(Number(body.row || 0));
        if (row < 2 || row > 5000) return fail(400, "bad row");
        const off = body.on === false;
        const data = body.action === "note"
          ? [{ range: `'${TAB}'!C${row}`, values: [[String(body.note || "").slice(0, 200)]] }]
          : body.action === "ordered"
            ? [{ range: `'${TAB}'!H${row}`, values: [[off ? "FALSE" : "TRUE"]] },
               { range: `'${TAB}'!I${row}`, values: [[off ? "" : stamp]] }]
            : [{ range: `'${TAB}'!F${row}`, values: [[off ? "FALSE" : "TRUE"]] },  // arrived ("done" alias)
               { range: `'${TAB}'!G${row}`, values: [[off ? "" : stamp]] },
               // exact time for the 15-minute "it's here" text; un-marking clears it,
               // so an accidental tap undone in time never texts anyone
               { range: `'${TAB}'!K${row}`, values: [[off ? "" : new Date().toISOString()]] },
               { range: `'${TAB}'!K1:L1`, values: [["Arrived (exact)", "Arrival texted"]] }];
        await sheets(`/values:batchUpdate`, {
          method: "POST",
          body: JSON.stringify({ valueInputOption: "RAW", data }),
        });
        return new Response(JSON.stringify({ ok: true }), { headers });
      }
      return fail(400, "unknown action");
    }
    return fail(405, "method not allowed");
  } catch (e) {
    return fail(500, String((e as Error).message || e).slice(0, 300));
  }
};
