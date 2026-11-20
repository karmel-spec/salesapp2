import { getLeads, getLead, appendTimeline, type Lead } from "./leads";
import { addUnfiled } from "./plaud-unfiled";
import { uploadObject, publicUrl, storageConfigured } from "./supastore";
import { whisperTranscribe, summarizeCall, transcriptionConfigured } from "./transcribe";
import { autoFolder } from "./folders";
import { notifyTelegram } from "./arnold";
import { config } from "./config";

/**
 * The finished-recording pipeline for Twilio calls (browser dialer, bridge,
 * forwarded inbound): download the audio → archive to Supabase (permanent
 * link) → Whisper transcript → Claude summary → file onto the lead's
 * conversation (matched by leadId for app-dialed calls, else by phone
 * number) or into the Dashboard's unfiled queue.
 *
 * Runs in the call-recording-background Netlify function (15-minute limit),
 * NOT inside the Twilio webhook: the webhook's function is cut off at 60s,
 * and Whisper alone takes longer than that on a 20+ minute call — those
 * calls were archived but never transcribed or filed, with no error logged
 * (11/17 28-min call, 11/19 25-min call).
 */

export interface RecordingJob {
  recordingSid: string;
  recordingUrl: string;
  callSid: string;
  durationSec: number | null;
  leadIdHint: string;
  direction: "outbound" | "inbound";
}

function twilioAuth(): string {
  return "Basic " + Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString("base64");
}

async function twilioGet(path: string): Promise<any> {
  const res = await fetch(`https://api.twilio.com${path}`, { headers: { Authorization: twilioAuth() } });
  if (!res.ok) throw new Error(`Twilio API ${path} failed (${res.status})`);
  return res.json();
}

/** The lead whose timeline logged this CallSid (the dialer's call_attempt). */
export async function leadForCallSid(callSid: string): Promise<Lead | undefined> {
  const { leads } = await getLeads(true);
  return leads.find((l) => l.timeline.some((e) => (e.text || "").includes(callSid)));
}

const log = (job: RecordingJob, msg: string) => console.log(`[call-recording ${job.recordingSid}] ${msg}`);

export async function processRecording(job: RecordingJob): Promise<{ filedTo: string }> {
  const { recordingSid, recordingUrl, callSid, durationSec, leadIdHint, direction } = job;
  const t0 = Date.now();
  const secs = () => `${Math.round((Date.now() - t0) / 1000)}s`;
  log(job, `start (${direction}, ${durationSec ?? "?"}s call${leadIdHint ? `, lead ${leadIdHint}` : ""})`);

  // 1. Pull the audio from Twilio and park it permanently.
  const audioRes = await fetch(`${recordingUrl}.mp3`, { headers: { Authorization: twilioAuth() } });
  if (!audioRes.ok) throw new Error(`recording download failed (${audioRes.status})`);
  const audio = Buffer.from(await audioRes.arrayBuffer());
  let audioUrl = "";
  if (storageConfigured()) {
    const objectPath = `call-audio/twilio-${recordingSid}.mp3`;
    await uploadObject("blp-media", objectPath, audio, "audio/mpeg");
    audioUrl = publicUrl("blp-media", objectPath);
  }
  log(job, `audio ${Math.round(audio.length / 1024)} KB archived at ${secs()}`);

  // 2. Whose call was this?
  let lead: Lead | undefined;
  let otherParty = "";
  if (leadIdHint) {
    lead = (await getLead(leadIdHint, true))?.lead;
  }
  if (!lead && callSid) {
    // App-dialed calls log a call_attempt naming the PARENT CallSid — the
    // same SID the recording belongs to.
    lead = await leadForCallSid(callSid);
  }
  if (!lead) {
    const call = await twilioGet(`/2010-04-01/Accounts/${config.twilioAccountSid}/Calls/${callSid}.json`).catch(() => null);
    otherParty = (direction === "inbound" ? call?.from : call?.to) || "";
    const digits = otherParty.replace(/\D/g, "").slice(-10);
    if (digits.length === 10) {
      const { leads } = await getLeads(true);
      const matches = leads.filter((l) => l.phoneDialable.endsWith(digits));
      lead =
        matches.find((l) => l.statusBucket === "new" || l.statusBucket === "active") ||
        matches.sort((a, b) => (b.lastTouchISO || "").localeCompare(a.lastTouchISO || ""))[0];
    }
  }

  // Already filed (a retry or a second kick)? Don't post it twice.
  // (A "processing failed" entry doesn't count — a backfill should still file it.)
  const filed = (t: string) => t.includes(`Twilio recording ${recordingSid}`) && !t.startsWith("⚠️ Recording processing failed");
  if (lead && lead.timeline.some((e) => filed(e.text || ""))) {
    log(job, `already on lead ${lead.id} — skipping`);
    return { filedTo: lead.id };
  }

  // 3. Transcribe + summarize (best-effort, key-gated).
  const mins = durationSec ? Math.round(durationSec / 60) : null;
  let transcript = "";
  let summary = "";
  if (transcriptionConfigured()) {
    try {
      transcript = await whisperTranscribe(audio, `${recordingSid}.mp3`);
      log(job, `transcript ${transcript.length} chars at ${secs()}`);
    } catch (e) {
      console.error(`[call-recording ${recordingSid}] whisper:`, e);
    }
  }
  if (transcript) {
    try {
      summary = await summarizeCall(transcript, {
        leadName: lead?.name || otherParty || "the caller",
        direction,
        durationSec,
      });
    } catch (e) {
      console.error(`[call-recording ${recordingSid}] summary:`, e);
    }
  }

  const title = `${direction === "inbound" ? "Incoming" : "Outbound"} recorded call${mins ? ` (${mins} min)` : ""}`;
  const bodyText =
    (summary ? `${summary}\n` : "") +
    (transcript ? `\nTranscript excerpt: ${transcript.slice(0, 400)}${transcript.length > 400 ? "…" : ""}\n` : "") +
    `(Twilio recording ${recordingSid}, call ${callSid}${transcript ? "" : transcriptionConfigured() ? " — transcript failed" : " — add OPENAI_API_KEY for transcripts"})` +
    (audioUrl ? `\n🎧 Audio: ${audioUrl}` : "");

  if (lead) {
    const found = await getLead(lead.id, true);
    if (found) {
      await appendTimeline(
        found.lead,
        found.shape,
        {
          at: new Date().toISOString(),
          who: "Phone",
          kind: "call",
          folder: autoFolder(found.lead.leadType, found.lead.headline, `${summary} ${transcript.slice(0, 500)}`),
          text: `📞 ${title} — "${found.lead.name}":\n${bodyText}`,
        },
        { touchLastContact: true }
      );
      log(job, `filed onto lead ${found.lead.id} at ${secs()}`);
      await notifyTelegram(
        `📞 <b>Recorded ${direction} call filed</b> → ${found.lead.name}${mins ? ` · ${mins} min` : ""}\n${(summary || "Transcript pending.").slice(0, 300)}`
      ).catch(() => {});
      return { filedTo: found.lead.id };
    }
  }

  // No lead matched — queue it for two-click filing on the Dashboard.
  await addUnfiled({
    recordingId: `twilio-${recordingSid}`,
    startedAt: new Date().toISOString(),
    title: `${title}${otherParty ? ` — ${otherParty}` : ""}`,
    durationSec,
    summary: summary || transcript.slice(0, 1200) || "No transcript available — listen to the audio.",
    transcriptExcerpt: transcript.slice(0, 6000),
    audioUrl,
  });
  log(job, `no lead matched — queued as unfiled at ${secs()}`);
  await notifyTelegram(
    `📞 <b>Recorded ${direction} call with no matching lead</b>${otherParty ? ` (${otherParty})` : ""}${mins ? ` · ${mins} min` : ""}\n` +
      `${(summary || "").slice(0, 250)}\n→ File it from the Dashboard's "Unfiled call recordings" card.`
  ).catch(() => {});
  return { filedTo: "unfiled" };
}

/**
 * Pipeline threw: put a visible "processing failed" entry on the lead (with
 * the audio link when it was archived) instead of leaving a bare
 * call_attempt. Backfill from the Dashboard/script once the cause is fixed.
 */
export async function recordFailure(job: RecordingJob, err: unknown): Promise<void> {
  const msg = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  console.error(`[call-recording ${job.recordingSid}] FAILED call ${job.callSid}:`, err);
  try {
    let lead = job.leadIdHint ? (await getLead(job.leadIdHint, true))?.lead : undefined;
    if (!lead && job.callSid) lead = await leadForCallSid(job.callSid);
    if (!lead) return;
    const found = await getLead(lead.id, true);
    if (!found) return;
    const audioUrl = storageConfigured() ? publicUrl("blp-media", `call-audio/twilio-${job.recordingSid}.mp3`) : "";
    await appendTimeline(found.lead, found.shape, {
      at: new Date().toISOString(),
      who: "Phone",
      kind: "call",
      text:
        `⚠️ Recording processing failed for this call — ${msg}. ` +
        `(Twilio recording ${job.recordingSid}, call ${job.callSid}; re-run with scripts/backfill-call-recordings.ts)` +
        (audioUrl ? `\n🎧 Audio: ${audioUrl}` : ""),
    });
  } catch (e) {
    console.error(`[call-recording ${job.recordingSid}] could not log the failure on the lead:`, e);
  }
}

/**
 * Backfill: run the normal pipeline for every completed recording on a
 * CallSid (Twilio /Calls/{sid}/Recordings). Safe to repeat — a recording
 * already on the lead is skipped.
 */
export async function jobsForCall(callSid: string): Promise<RecordingJob[]> {
  const acct = config.twilioAccountSid;
  const [call, recs] = await Promise.all([
    twilioGet(`/2010-04-01/Accounts/${acct}/Calls/${callSid}.json`),
    twilioGet(`/2010-04-01/Accounts/${acct}/Calls/${callSid}/Recordings.json`),
  ]);
  const lead = await leadForCallSid(callSid);
  // A call the Sales App logged a dial for (browser or bridge — a bridge
  // call's leg is placed TO the rep's phone) is outbound.
  const direction: "outbound" | "inbound" =
    lead || String(call?.from || "").startsWith("client:") ? "outbound" : "inbound";
  return (recs?.recordings || [])
    .filter((r: any) => r.status === "completed")
    .map((r: any) => ({
      recordingSid: r.sid,
      recordingUrl: `https://api.twilio.com${String(r.uri).replace(/\.json$/, "")}`,
      callSid,
      durationSec: Number(r.duration) || null,
      leadIdHint: lead?.id || "",
      direction,
    }));
}
