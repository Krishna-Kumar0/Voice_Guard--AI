import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config, loadConfig } from './config.js';
import { auditCall } from './engine/auditor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SAMPLE_CALLS_PATH = path.resolve(__dirname, '../data/sampleCalls.json');

function parseCliArgs(argv) {
  const args = {
    mode: 'offline',
    limit: null,
    all: false,
    json: false,
  };

  for (const token of argv) {
    if (token.startsWith('--mode=')) {
      const value = token.slice('--mode='.length).trim().toLowerCase();
      if (value === 'offline' || value === 'live') {
        args.mode = value;
      } else {
        throw new Error(`Invalid --mode="${value}". Supported values: offline, live`);
      }
    } else if (token.startsWith('--limit=')) {
      const parsed = Number.parseInt(token.slice('--limit='.length), 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --limit value "${token}". Must be a positive integer.`);
      }
      args.limit = parsed;
    } else if (token === '--all') {
      args.all = true;
    } else if (token === '--json') {
      args.json = true;
    }
  }

  // Bound live demo runs by default unless user explicitly passes --limit=N or --all
  if (args.mode === 'live' && args.limit === null && !args.all) {
    args.limit = 3;
  }

  return args;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const rawCalls = await fs.readFile(SAMPLE_CALLS_PATH, 'utf8');
  const allCalls = JSON.parse(rawCalls);
  const callsToProcess = cli.limit ? allCalls.slice(0, cli.limit) : allCalls;

  let runtimeConfig = config;
  if (cli.mode === 'live') {
    runtimeConfig = loadConfig({
      ...process.env,
      AUDIT_MODE: 'live',
      GEMINI_API_KEY: config.GEMINI_API_KEY || process.env.GEMINI_API_KEY,
      GEMINI_MODEL: config.GEMINI_MODEL || process.env.GEMINI_MODEL,
    });
  }

  const totalStart = performance.now();
  const reports = [];
  let processingFailureCount = 0;

  for (const call of callsToProcess) {
    try {
      const report = await auditCall(call, {
        mode: cli.mode,
        apiKey: runtimeConfig.GEMINI_API_KEY,
        model: runtimeConfig.GEMINI_MODEL,
        timeoutMs: runtimeConfig.LLM_TIMEOUT_MS,
        maxRetries: runtimeConfig.LLM_MAX_RETRIES,
      });
      reports.push(report);
    } catch (error) {
      processingFailureCount += 1;
      console.error(`Processing failure for ${call.callId}: ${error.message}`);
    }
  }

  const totalElapsedMs = Number((performance.now() - totalStart).toFixed(2));
  const counts = {
    PASS: reports.filter((r) => r.status === 'PASS').length,
    FAIL: reports.filter((r) => r.status === 'FAIL').length,
    REVIEW: reports.filter((r) => r.status === 'REVIEW').length,
  };

  if (cli.json) {
    console.log(
      JSON.stringify(
        {
          evaluationMode: cli.mode,
          totalCallsProcessed: callsToProcess.length,
          counts,
          processingFailureCount,
          totalElapsedMs,
          reports,
        },
        null,
        2
      )
    );
    return;
  }

  console.log('=== VoiceGuard AI — End-to-End Audit Pipeline Demo ===');
  console.log(`Evaluation Mode: ${cli.mode} | Calls Selected: ${callsToProcess.length}`);
  console.log('');

  for (const report of reports) {
    const policyIds = [...new Set(report.violations.map((v) => v.policyId))];
    const hardCount = report.violations.filter(
      (v) => v.findingType === 'HARD_INVARIANT_VIOLATION'
    ).length;

    console.log(
      `${report.callId} | mode=${report.evaluationMode} | status=${report.status} | policies=${policyIds.length > 0 ? policyIds.join(',') : 'none'} | hard=${hardCount} | semantic=${report.evaluationCoverage.semanticEvaluation} | humanReview=${report.requiresHumanReview} | duration=${report.processingDurationMs}ms`
    );

    for (const v of report.violations) {
      const ref = v.turnId || v.eventId || 'call';
      console.log(`   - [${v.policyId} | ${v.severity} | ${v.findingType} @ ${ref}] ${v.explanation}`);
      console.log(`     Evidence: ${v.evidence}`);
    }

    if (report.status === 'REVIEW' && report.reviewReasons.length > 0) {
      console.log(`   - Review Reason(s): ${report.reviewReasons.join(' ; ')}`);
    }
  }

  console.log('');
  console.log('=== Demo Summary ===');
  console.log(`Total Calls Processed: ${callsToProcess.length}`);
  console.log(`PASS: ${counts.PASS} | FAIL: ${counts.FAIL} | REVIEW: ${counts.REVIEW}`);
  console.log(`Processing Failures: ${processingFailureCount}`);
  console.log(`Evaluation Mode: ${cli.mode}`);
  console.log(`Total Elapsed Time: ${totalElapsedMs} ms`);
  if (cli.mode === 'offline') {
    console.log(
      'Note: In offline mode, REVIEW indicates deterministic & structured-state checks found no violation, while LLM semantic evaluation was unavailable—it does not mean the conversation is unsafe.'
    );
  }
}

main().catch((error) => {
  console.error('Demo execution failed:', error.message);
  process.exitCode = 1;
});
