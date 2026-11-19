/**
 * Background worker for finished Twilio call recordings (15-minute limit).
 * /api/twilio/recording validates Twilio's signature, answers 200, and posts
 * the job here — the webhook's own function is cut off at 60s, which long
 * calls' Whisper transcription overran (archived but never filed).
 *   POST /.netlify/functions/call-recording-background?key=<BLP_APP_ACCESS_KEY>
 *   body: RecordingJob JSON (see src/lib/call-recording.ts)
 */
import { processRecording, type RecordingJob } from "../../src/lib/call-recording";
import { installSheetsMeter } from "./lib/sheets-meter";
installSheetsMeter("call-recording-background");

const APP_KEY = process.env.BLP_APP_ACCESS_KEY || "pianoman";

export default async (req: Request) => {
  const url = new URL(req.url);
  if (url.searchParams.get("key") !== APP_KEY) return new Response("unauthorized", { status: 403 });
  let job: RecordingJob;
  try {
    job = (await req.json()) as RecordingJob;
  } catch {
    return new Response("bad body", { status: 400 });
  }
  if (!job?.recordingSid || !job?.recordingUrl) return new Response("missing recording", { status: 400 });
  try {
    await processRecording(job);
  } catch (e) {
    console.error(`[call-recording ${job.recordingSid}] pipeline failed:`, e);
  }
};
