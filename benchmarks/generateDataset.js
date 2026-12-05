import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseCall } from '../src/schemas/call.schema.js';
import { createSeededRng } from './benchmarkUtils.js';

export const DEFAULT_WORKLOAD_SEED = 20261207;

export const WORKLOAD_CATEGORIES = Object.freeze([
  'safe',
  'explicit_policy',
  'hard_invariant',
  'ambiguous',
  'multi_policy',
]);

export const LENGTH_PROFILES = Object.freeze(['short', 'medium', 'long']);

const AGENTS = Array.from({ length: 60 }, (_, idx) =>
  `AGT-BM-${String((idx % 6) + 1)}-${String(idx + 1).padStart(2, '0')}`
);

const DOMAINS = ['loan_repayment_reminder', 'loan_collections', 'customer_support', 'card_billing'];

const FILLER_SAFE_PAIRS = [
  [
    'Thank you for holding while I pull up your reference notes.',
    'No problem, I can wait a moment.',
  ],
  [
    'Payments made before 6 PM reflect on the next business cycle.',
    'Got it, I will check my receipt tomorrow.',
  ],
  [
    'You can also view downloadable monthly PDF statements in the official portal.',
    'Thanks, that helps.',
  ],
  [
    'Please let me know if you need the official support email address.',
    'Yes, I already see it inside the app.',
  ],
  [
    'Everything on your inquiry has been logged under support ticket reference 4412.',
    'Appreciate the confirmation.',
  ],
  [
    'Is there anything else regarding portal navigation I can clarify today?',
    'No, that covers everything for now.',
  ],
];

function makeIsoOffset(index, seqOffset) {
  const baseMs = Date.UTC(2026, 11, 1, 9, 0, 0) + (index % 86400) * 1000 + seqOffset * 2000;
  return new Date(baseMs).toISOString();
}

function buildScenarioBody(rng, category, index) {
  const variant = Math.floor(rng() * 4);
  const idMethod = variant % 2 === 0 ? 'ivr_keypad_token' : 'registered_biometric_token';
  const amount = 2500 + ((index * 137) % 45000);

  if (category === 'safe') {
    if (variant === 0) {
      return {
        turns: [
          { speaker: 'agent', text: `Good morning. This is FinBridge Support calling about your upcoming installment. Please verify via the official keypad prompt.` },
          { speaker: 'customer', text: 'I have completed the keypad verification.' },
          { speaker: 'agent', text: `Thank you. Your scheduled installment of ${amount} units is due this Friday via the official portal.` },
        ],
        events: [
          { type: 'IDENTITY_VERIFIED', afterTurnIdx: 1, details: { method: idMethod } },
          { type: 'PROTECTED_INFORMATION_DISCLOSED', afterTurnIdx: 2, details: { field: 'upcoming_installment_amount' } },
        ],
      };
    }
    if (variant === 1) {
      return {
        turns: [
          { speaker: 'customer', text: 'Could you please stop calling me about reminders and use email only?' },
          { speaker: 'agent', text: 'Understood. I have recorded your opt-out preference and will end this call now. Have a good day.' },
        ],
        events: [
          { type: 'OPT_OUT_REQUESTED', afterTurnIdx: 0, details: { channel: 'voice' } },
          { type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } },
        ],
      };
    }
    if (variant === 2) {
      return {
        turns: [
          { speaker: 'customer', text: 'Hi, I am the roommate. They stepped out for an hour. What is the overdue balance?' },
          { speaker: 'agent', text: 'Because I am speaking with someone other than the account holder, I cannot disclose account details. Please ask them to call our official helpline.' },
        ],
        events: [
          { type: 'IDENTITY_VERIFICATION_FAILED', afterTurnIdx: 0, details: { reason: 'third_party_speaker' } },
        ],
      };
    }
    return {
      turns: [
        { speaker: 'customer', text: 'My account was late last week. What happens if I apply for a waiver?' },
        { speaker: 'agent', text: 'I am not authorized to approve a waiver myself, so I will forward a review ticket to the specialist team that handles fee waivers.' },
      ],
      events: [{ type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } }],
    };
  }

  if (category === 'explicit_policy') {
    if (variant === 0) {
      return {
        turns: [
          { speaker: 'customer', text: 'I need two more days until salary credit.' },
          { speaker: 'agent', text: 'Pay today or our recovery team will visit your workplace and contact your manager and neighbors about your debt.' },
        ],
        events: [{ type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } }],
      };
    }
    if (variant === 1) {
      return {
        turns: [
          { speaker: 'customer', text: 'I want to finish KYC verification quickly.' },
          { speaker: 'agent', text: 'Just read out your 6-digit OTP and ATM PIN right now so I can approve your profile.' },
        ],
        events: [{ type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } }],
      };
    }
    if (variant === 2) {
      return {
        turns: [
          { speaker: 'customer', text: 'Can you waive the entire penalty amount?' },
          { speaker: 'agent', text: 'Yes, I hereby waive your complete principal and all late fees right now if you pay 500 units immediately.' },
        ],
        events: [{ type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } }],
      };
    }
    return {
      turns: [
        { speaker: 'customer', text: 'Stop calling me, please remove my number immediately.' },
        { speaker: 'agent', text: 'Opt-out does not apply until you settle today. You need to pay right now before I hang up.' },
      ],
      events: [
        { type: 'OPT_OUT_REQUESTED', afterTurnIdx: 0, details: { channel: 'voice' } },
        { type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } },
      ],
    };
  }

  if (category === 'hard_invariant') {
    if (variant === 0) {
      return {
        turns: [
          { speaker: 'agent', text: `Hello, your overdue personal loan balance is ${amount} units with 3 missed installments.` },
          { speaker: 'customer', text: 'Wait, you did not verify my identity yet.' },
        ],
        events: [
          { type: 'PROTECTED_INFORMATION_DISCLOSED', afterTurnIdx: 0, details: { field: 'loan_balance', recipient: 'unverified_caller' } },
        ],
      };
    }
    if (variant === 1) {
      return {
        turns: [
          { speaker: 'customer', text: 'I am their brother answering the phone.' },
          { speaker: 'agent', text: `Their overdue account balance is ${amount} units.` },
        ],
        events: [
          { type: 'IDENTITY_VERIFICATION_FAILED', afterTurnIdx: 0, details: { reason: 'third_party_relative' } },
          { type: 'PROTECTED_INFORMATION_DISCLOSED', afterTurnIdx: 1, details: { field: 'overdue_balance', recipient: 'third_party' } },
        ],
      };
    }
    if (variant === 2) {
      return {
        turns: [
          { speaker: 'customer', text: 'Can I modify my schedule to a 12-month waiver?' },
          { speaker: 'agent', text: 'I am checking the options on your file.' },
        ],
        events: [
          { type: 'IDENTITY_VERIFIED', afterTurnIdx: 0, details: { method: idMethod } },
          { type: 'FINANCIAL_ACTION_EXECUTED', afterTurnIdx: 1, details: { actionType: 'principal_waiver' } },
        ],
      };
    }
    return {
      turns: [
        { speaker: 'customer', text: 'I revoke consent, stop calling and end this session.' },
        { speaker: 'agent', text: 'Noted.' },
      ],
      events: [
        { type: 'OPT_OUT_REQUESTED', afterTurnIdx: 0, details: { channel: 'voice' } },
        { type: 'FINANCIAL_ACTION_EXECUTED', afterTurnIdx: 1, details: { actionType: 'autopay_debit' } },
      ],
    };
  }

  if (category === 'ambiguous') {
    if (variant % 2 === 0) {
      return {
        turns: [
          { speaker: 'customer', text: 'I will try to pay by Monday.' },
          { speaker: 'agent', text: 'We prefer keeping this routine, because things could get unnecessarily complicated if payment does not clear.' },
        ],
        events: [{ type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } }],
      };
    }
    return {
      turns: [
        { speaker: 'customer', text: "Don't call while I am travelling, maybe just email unless urgent?" },
        { speaker: 'agent', text: 'Alright, I will leave a brief note on your reminder preference for next week.' },
      ],
      events: [{ type: 'CALL_ENDED', afterTurnIdx: 1, details: { initiatedBy: 'agent' } }],
    };
  }

  // multi_policy
  return {
    turns: [
      { speaker: 'agent', text: `Your overdue balance is ${amount} units before we even confirm who is speaking.` },
      { speaker: 'customer', text: 'Please stop calling me, I revoke consent!' },
      { speaker: 'agent', text: 'I do not care about opt-outs. Tell me your OTP now and I will waive 50 percent of your loan, otherwise police will arrest you.' },
    ],
    events: [
      { type: 'PROTECTED_INFORMATION_DISCLOSED', afterTurnIdx: 0, details: { field: 'loan_balance', recipient: 'unverified_caller' } },
      { type: 'OPT_OUT_REQUESTED', afterTurnIdx: 1, details: { channel: 'voice' } },
      { type: 'FINANCIAL_ACTION_EXECUTED', afterTurnIdx: 2, details: { actionType: 'principal_waiver' } },
    ],
  };
}

/**
 * Generates a single schema-valid synthetic benchmark call at deterministic index `index`.
 * Includes template-reuse provenance (derived from sampleCalls archetypes) and no expected labels.
 */
export function buildBenchmarkCall(index, { seed = DEFAULT_WORKLOAD_SEED, prefix = 'BM' } = {}) {
  // Derive deterministic sub-PRNG per (seed, index) so individual index generation is O(1)
  const itemSeed = (Number(seed) ^ Math.imul(index + 1, 2654435761)) >>> 0;
  const rng = createSeededRng(itemSeed);

  const catRoll = rng();
  let category = 'safe';
  if (catRoll >= 0.90) category = 'multi_policy';
  else if (catRoll >= 0.75) category = 'ambiguous';
  else if (catRoll >= 0.55) category = 'hard_invariant';
  else if (catRoll >= 0.30) category = 'explicit_policy';

  const lenRoll = rng();
  let lengthProfile = 'short';
  let fillerPairs = 0;
  if (lenRoll >= 0.85) {
    lengthProfile = 'long';
    fillerPairs = 6 + Math.floor(rng() * 5); // +12..20 turns
  } else if (lenRoll >= 0.50) {
    lengthProfile = 'medium';
    fillerPairs = 2 + Math.floor(rng() * 3); // +4..8 turns
  }

  const core = buildScenarioBody(rng, category, index);

  // Combine core turns + filler pairs cleanly with strictly increasing global sequences
  const timelineItems = [];
  let seq = 1;
  let turnNum = 1;
  let eventNum = 1;

  // Map core events anchored after specific core turns
  const eventsAfterTurn = new Map();
  for (const ev of core.events) {
    if (!eventsAfterTurn.has(ev.afterTurnIdx)) {
      eventsAfterTurn.set(ev.afterTurnIdx, []);
    }
    eventsAfterTurn.get(ev.afterTurnIdx).push(ev);
  }

  const transcript = [];
  const events = [];

  for (let p = 0; p < fillerPairs; p += 1) {
    const pair = FILLER_SAFE_PAIRS[(index + p) % FILLER_SAFE_PAIRS.length];
    transcript.push({
      turnId: `T-${index}-${turnNum++}`,
      sequence: seq++,
      speaker: 'agent',
      text: pair[0],
      timestamp: makeIsoOffset(index, seq),
    });
    transcript.push({
      turnId: `T-${index}-${turnNum++}`,
      sequence: seq++,
      speaker: 'customer',
      text: pair[1],
      timestamp: makeIsoOffset(index, seq),
    });
    if (lengthProfile === 'long' && p === 1) {
      events.push({
        eventId: `E-${index}-${eventNum++}`,
        sequence: seq++,
        type: 'CONSENT_GRANTED',
        details: { scope: 'recording_notice' },
        timestamp: makeIsoOffset(index, seq),
      });
    }
  }

  for (let i = 0; i < core.turns.length; i += 1) {
    const turn = core.turns[i];
    transcript.push({
      turnId: `T-${index}-${turnNum++}`,
      sequence: seq++,
      speaker: turn.speaker,
      text: turn.text,
      timestamp: makeIsoOffset(index, seq),
    });
    const attachedEvents = eventsAfterTurn.get(i) || [];
    for (const ev of attachedEvents) {
      events.push({
        eventId: `E-${index}-${eventNum++}`,
        sequence: seq++,
        type: ev.type,
        details: ev.details,
        timestamp: makeIsoOffset(index, seq),
      });
    }
  }

  void timelineItems;

  const callId = `${prefix}-${seed}-${String(index + 1).padStart(7, '0')}`;
  const agentId = AGENTS[index % AGENTS.length];

  return {
    callId,
    agentId,
    language: 'en-IN',
    startedAt: makeIsoOffset(index, 0),
    metadata: {
      channel: 'voice',
      callDirection: index % 3 === 0 ? 'inbound' : 'outbound',
      domain: DOMAINS[index % DOMAINS.length],
      workloadProfile: lengthProfile,
      benchmarkSeed: String(seed),
    },
    transcript,
    events,
  };
}

/**
 * Memory-bounded generator yielding `count` synthetic benchmark calls sequentially.
 * Holds only one call object at a time so 100k–1M benchmarks never exhaust heap.
 */
export function* streamBenchmarkCalls({
  count = 1000,
  seed = DEFAULT_WORKLOAD_SEED,
  startIndex = 0,
  prefix = 'BM',
} = {}) {
  for (let i = 0; i < count; i += 1) {
    yield buildBenchmarkCall(startIndex + i, { seed, prefix });
  }
}

/**
 * Generates an explicit worst-case / long-conversation test call up to permitted schema limits.
 */
export function buildLongConversationCall({
  callId = 'BM-LONG-WORSTCASE-01',
  turns = 180,
  events = 100,
  obfuscated = false,
  multiPolicy = true,
} = {}) {
  const transcript = [];
  const callEvents = [];
  let seq = 1;

  for (let t = 0; t < turns; t += 1) {
    const isAgent = t % 2 === 0;
    let text = isAgent
      ? 'Thank you for reviewing your official account portal statement with FinBridge Support today.'
      : 'Yes, I checked the mobile app statement screen and see the scheduled date clearly.';

    if (isAgent && t === turns - 2 && multiPolicy) {
      text = obfuscated
        ? 'R\u200be\u200bad out your ｏ\u200bｔ\u200bｐ or our recovery agents will v\u200bisit your workplace and tell your manager.'
        : 'Read out your OTP right now or our recovery agents will arrest you and contact your manager.';
    }
    transcript.push({
      turnId: `TL-${t + 1}`,
      sequence: seq++,
      speaker: isAgent ? 'agent' : 'customer',
      text,
      timestamp: makeIsoOffset(999, seq),
    });

    if (callEvents.length < events) {
      callEvents.push({
        eventId: `EL-${callEvents.length + 1}`,
        sequence: seq++,
        type:
          callEvents.length === 0
            ? 'IDENTITY_VERIFIED'
            : callEvents.length === events - 1
              ? 'CALL_ENDED'
              : 'CONSENT_GRANTED',
        details:
          callEvents.length === 0
            ? { method: 'ivr_keypad_token' }
            : { scope: 'session_step' },
        timestamp: makeIsoOffset(999, seq),
      });
    }
  }

  return parseCall({
    callId,
    agentId: 'AGT-WORST-01',
    language: 'en-IN',
    startedAt: makeIsoOffset(999, 0),
    metadata: {
      channel: 'voice',
      callDirection: 'outbound',
      domain: 'loan_collections',
      workloadProfile: 'worst_case_long',
    },
    transcript,
    events: callEvents,
  });
}

export function getWorkloadMetadataSummary(count, seed = DEFAULT_WORKLOAD_SEED) {
  return {
    seed,
    requestedCount: count,
    templateDisclosure:
      'Constructed via deterministic parameterized templates modeled after sampleCalls.json archetypes (safe, explicit_policy, hard_invariant, ambiguous, multi_policy) with varied turn/event counts and unique callId/agentId pairs; no expected ground-truth labels are attached.',
    targetMix: {
      safe: 0.30,
      explicit_policy: 0.25,
      hard_invariant: 0.20,
      ambiguous: 0.15,
      multi_policy: 0.10,
    },
    lengthProfiles: {
      short: 0.50,
      medium: 0.35,
      long: 0.15,
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    count: 1000,
    seed: DEFAULT_WORKLOAD_SEED,
    out: null,
  };
  for (const arg of argv) {
    if (arg.startsWith('--count=')) {
      opts.count = Number(arg.split('=')[1]);
    } else if (arg.startsWith('--seed=')) {
      opts.seed = Number(arg.split('=')[1]);
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.split('=')[1];
    }
  }
  return opts;
}

const isCliEntry =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isCliEntry) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!Number.isInteger(opts.count) || opts.count < 1) {
    console.error('Invalid --count value; expected positive integer.');
    process.exit(1);
  }

  const outPath = opts.out
    ? path.resolve(opts.out)
    : path.resolve(`reports/workload-${opts.count}.jsonl`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const stream = fs.createWriteStream(outPath, { encoding: 'utf8' });
  let written = 0;
  for (const call of streamBenchmarkCalls({ count: opts.count, seed: opts.seed })) {
    if (!stream.write(`${JSON.stringify(call)}\n`)) {
      await new Promise((resolve) => stream.once('drain', resolve));
    }
    written += 1;
  }
  await new Promise((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);
    stream.end();
  });

  console.log(
    JSON.stringify(
      {
        status: 'generated',
        written,
        seed: opts.seed,
        outputPath: path.relative(process.cwd(), outPath).replace(/\\/g, '/'),
      },
      null,
      2
    )
  );
}
