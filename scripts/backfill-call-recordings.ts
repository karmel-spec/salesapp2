/**
 * File missed Twilio call recordings onto their leads (same pipeline as the
 * live webhook; already-filed recordings are skipped).
 *   set -a; source .env.local; set +a
 *   npx tsx scripts/backfill-call-recordings.ts CA… CA… [--dry]
 */
import { jobsForCall, processRecording, recordFailure } from "../src/lib/call-recording";

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  for (const callSid of args.filter((a) => a.startsWith("CA"))) {
    const jobs = await jobsForCall(callSid);
    if (!jobs.length) console.log(`${callSid}: no completed recordings`);
    for (const job of jobs) {
      console.log(`${callSid}: ${job.recordingSid} ${job.durationSec}s ${job.direction} → lead ${job.leadIdHint || "(match by phone)"}`);
      if (dry) continue;
      try {
        const r = await processRecording(job);
        console.log(`  filed → ${r.filedTo}`);
      } catch (e) {
        await recordFailure(job, e);
      }
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
