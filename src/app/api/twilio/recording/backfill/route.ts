import { NextRequest, NextResponse, after } from "next/server";
import { requireSession } from "@/lib/api";
import { jobsForCall, processRecording, recordFailure, type RecordingJob } from "@/lib/call-recording";
import { config } from "@/lib/config";

export const dynamic = "force-dynamic";

/**
 * Admin backfill: POST { callSids: ["CA…", …] } → for each CallSid, fetch its
 * completed recordings from Twilio and run the normal archive → transcribe →
 * summarize → file pipeline. Recordings already on the lead are skipped.
 * In production each recording goes to call-recording-background (the 60s
 * limit here is too short for Whisper on long calls).
 */
export async function POST(req: NextRequest) {
  const guard = requireSession(req);
  if (guard) return guard;
  const body = (await req.json().catch(() => ({}))) as { callSids?: string[] };
  const sids = (body.callSids || []).filter((s) => /^CA[0-9a-f]{32}$/.test(s)).slice(0, 25);
  if (!sids.length) return NextResponse.json({ error: "callSids: list of Twilio CallSids (CA…)" }, { status: 400 });

  const results: { callSid: string; recordings: string[]; leadId: string; error?: string }[] = [];
  const jobs: RecordingJob[] = [];
  for (const callSid of sids) {
    try {
      const js = await jobsForCall(callSid);
      jobs.push(...js);
      results.push({ callSid, recordings: js.map((j) => j.recordingSid), leadId: js[0]?.leadIdHint || "" });
    } catch (e) {
      results.push({ callSid, recordings: [], leadId: "", error: (e as Error).message });
    }
  }

  const prod = process.env.NODE_ENV === "production";
  const site = process.env.URL || config.publicBaseUrl;
  after(async () => {
    for (const job of jobs) {
      console.log(`[recording backfill] CallSid=${job.callSid} RecordingSid=${job.recordingSid} lead=${job.leadIdHint || "-"}`);
      if (prod) {
        const r = await fetch(
          `${site}/.netlify/functions/call-recording-background?key=${encodeURIComponent(config.accessKey)}`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(job) }
        ).catch(() => null);
        if (r?.status === 202) continue;
      }
      try {
        await processRecording(job);
      } catch (e) {
        await recordFailure(job, e);
      }
    }
  });
  return NextResponse.json({ ok: true, queued: jobs.length, results });
}
