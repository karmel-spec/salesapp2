import crypto from "crypto";
import { NextRequest, NextResponse, after } from "next/server";
import { processRecording, recordFailure, type RecordingJob } from "@/lib/call-recording";
import { config } from "@/lib/config";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Twilio recordingStatusCallback: a bridged (outbound) or forwarded
 * (inbound) call finished recording. We validate, answer 200 at once (so
 * Twilio never retries) and hand the job to the call-recording-background
 * Netlify function, which archives, transcribes, summarizes and files it
 * (src/lib/call-recording.ts). It can't run here: this function is cut off
 * at 60s, and Whisper on a 20+ minute call takes longer — those calls were
 * archived but silently never filed. Local dev (no Netlify functions) runs
 * the pipeline in-process instead.
 */

function validSignature(url: string, params: URLSearchParams, signature: string | null): boolean {
  if (!config.twilioAuthToken) return true; // unconfigured dev fallback
  if (!signature) return false;
  const data =
    url +
    [...params.keys()]
      .sort()
      .map((k) => k + params.get(k))
      .join("");
  const expected = crypto.createHmac("sha1", config.twilioAuthToken).update(data).digest("base64");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Post the job to the background worker; true when Netlify accepted it (202). */
async function kickBackground(job: RecordingJob): Promise<boolean> {
  if (process.env.NODE_ENV !== "production") return false; // next dev: no Netlify functions
  const site = process.env.URL || config.publicBaseUrl;
  try {
    const res = await fetch(
      `${site}/.netlify/functions/call-recording-background?key=${encodeURIComponent(config.accessKey)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(job) }
    );
    if (res.status === 202) return true;
    console.error(`[call-recording ${job.recordingSid}] background kick → ${res.status}; running inline`);
  } catch (e) {
    console.error(`[call-recording ${job.recordingSid}] background kick failed; running inline:`, e);
  }
  return false;
}

export async function POST(req: NextRequest) {
  const raw = await req.text();
  const params = new URLSearchParams(raw);
  const url = `${config.publicBaseUrl}/api/twilio/recording${req.nextUrl.search}`;
  const tag = `CallSid=${params.get("CallSid") || "-"} RecordingSid=${params.get("RecordingSid") || "-"} status=${params.get("RecordingStatus") || "-"}`;
  if (!validSignature(url, params, req.headers.get("x-twilio-signature"))) {
    console.error(`[twilio/recording] ${tag} → 403 bad signature (signed URL must be ${url})`);
    return NextResponse.json({ error: "Invalid Twilio signature" }, { status: 403 });
  }

  const status = params.get("RecordingStatus");
  const job: RecordingJob = {
    recordingSid: params.get("RecordingSid") || "",
    recordingUrl: params.get("RecordingUrl") || "",
    callSid: params.get("CallSid") || "",
    durationSec: Number(params.get("RecordingDuration")) || null,
    leadIdHint: req.nextUrl.searchParams.get("leadId") || "",
    direction: (req.nextUrl.searchParams.get("direction") || "outbound") as "outbound" | "inbound",
  };

  if (status !== "completed" || !job.recordingSid || !job.recordingUrl) {
    console.log(`[twilio/recording] ${tag} → 200 ignored`);
    return NextResponse.json({ ok: true, ignored: status });
  }
  console.log(`[twilio/recording] ${tag} duration=${job.durationSec ?? "?"}s lead=${job.leadIdHint || "-"} → 200 queued`);

  after(async () => {
    if (await kickBackground(job)) return;
    try {
      await processRecording(job);
    } catch (e) {
      await recordFailure(job, e);
    }
  });

  return NextResponse.json({ ok: true });
}
