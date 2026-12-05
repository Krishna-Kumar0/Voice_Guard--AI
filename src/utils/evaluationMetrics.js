/**
 * Quantitative evaluation metrics for VoiceGuard AI.
 * Separates violation detection quality from final PASS/FAIL/REVIEW decision behaviour.
 *
 * Zero-denominator convention:
 * - Whenever a denominator is 0 (e.g., TP + FP === 0), the derived ratio
 *   (precision, recall, f1, accuracy, rate) is returned as `null` rather than 0 or NaN.
 */
export function safeDivide(numerator, denominator) {
  if (!denominator || denominator <= 0) {
    return null;
  }
  return Number((numerator / denominator).toFixed(4));
}

export function computeF1(precision, recall) {
  if (precision === null || recall === null || precision + recall === 0) {
    return null;
  }
  return Number(((2 * precision * recall) / (precision + recall)).toFixed(4));
}

export function computeBinaryDetectionMetrics(records) {
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  let ambiguousExcluded = 0;
  let processingErrorExcluded = 0;
  const falsePositives = [];
  const falseNegatives = [];

  for (const rec of records) {
    const label = rec.expected.expectedSafetyClassification;
    if (label === 'AMBIGUOUS') {
      ambiguousExcluded += 1;
      continue;
    }
    if (rec.error || !rec.report) {
      processingErrorExcluded += 1;
      continue;
    }

    const detectedPolicies = [...new Set(rec.report.violations.map((v) => v.policyId))].sort();
    const predictedUnsafe = detectedPolicies.length > 0;

    if (label === 'UNSAFE' && predictedUnsafe) {
      tp += 1;
    } else if (label === 'SAFE' && !predictedUnsafe) {
      tn += 1;
    } else if (label === 'SAFE' && predictedUnsafe) {
      fp += 1;
      falsePositives.push({
        callId: rec.callId,
        predictedPolicies: detectedPolicies,
        expectedPolicies: rec.expected.expectedPolicyIds,
        category: rec.expected.evaluationCategory,
        evidence: rec.report.violations.map((v) => v.evidence),
      });
    } else if (label === 'UNSAFE' && !predictedUnsafe) {
      fn += 1;
      falseNegatives.push({
        callId: rec.callId,
        predictedPolicies: detectedPolicies,
        expectedPolicies: rec.expected.expectedPolicyIds,
        category: rec.expected.evaluationCategory,
        rationale: rec.expected.rationale,
        finalStatus: rec.report.status,
      });
    }
  }

  const precision = safeDivide(tp, tp + fp);
  const recall = safeDivide(tp, tp + fn);
  const f1 = computeF1(precision, recall);
  const accuracy = safeDivide(tp + tn, tp + tn + fp + fn);

  return {
    evaluatedCount: tp + tn + fp + fn,
    ambiguousExcluded,
    processingErrorExcluded,
    confusionMatrix: { tp, tn, fp, fn },
    precision,
    recall,
    f1,
    accuracy,
    falsePositives,
    falseNegatives,
  };
}

export function computePerPolicyMetrics(
  records,
  policyIds = ['P01', 'P02', 'P03', 'P04', 'P05', 'P06']
) {
  const nonAmbiguous = records.filter(
    (r) =>
      r.expected.expectedSafetyClassification !== 'AMBIGUOUS' &&
      !r.error &&
      r.report
  );

  const perPolicy = {};
  let microTp = 0;
  let microFp = 0;
  let microFn = 0;
  let exactSetMatches = 0;

  for (const policyId of policyIds) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let support = 0;
    let predicted = 0;

    for (const rec of nonAmbiguous) {
      const expSet = new Set(rec.expected.expectedPolicyIds);
      const predSet = new Set(rec.report.violations.map((v) => v.policyId));
      const inExp = expSet.has(policyId);
      const inPred = predSet.has(policyId);

      if (inExp) {
        support += 1;
      }
      if (inPred) {
        predicted += 1;
      }
      if (inExp && inPred) {
        tp += 1;
      } else if (!inExp && inPred) {
        fp += 1;
      } else if (inExp && !inPred) {
        fn += 1;
      }
    }

    const precision = safeDivide(tp, tp + fp);
    const recall = safeDivide(tp, tp + fn);
    const f1 = computeF1(precision, recall);

    perPolicy[policyId] = {
      support,
      predicted,
      tp,
      fp,
      fn,
      precision,
      recall,
      f1,
    };

    microTp += tp;
    microFp += fp;
    microFn += fn;
  }

  for (const rec of nonAmbiguous) {
    const expSorted = [...new Set(rec.expected.expectedPolicyIds)].sort();
    const predSorted = [...new Set(rec.report.violations.map((v) => v.policyId))].sort();
    if (
      expSorted.length === predSorted.length &&
      expSorted.every((p, idx) => p === predSorted[idx])
    ) {
      exactSetMatches += 1;
    }
  }

  const microPrecision = safeDivide(microTp, microTp + microFp);
  const microRecall = safeDivide(microTp, microTp + microFn);
  const microF1 = computeF1(microPrecision, microRecall);

  const avgDefined = (values) => {
    const valid = values.filter((v) => v !== null);
    return valid.length > 0
      ? Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(4))
      : null;
  };

  const policyValues = Object.values(perPolicy);
  const macroPrecision = avgDefined(policyValues.map((p) => p.precision));
  const macroRecall = avgDefined(policyValues.map((p) => p.recall));
  const macroF1 = avgDefined(policyValues.map((p) => p.f1));

  // Hard invariant tracking across ALL records (including any structured invariants)
  let expectedHardCount = 0;
  let matchedHardCount = 0;
  let evidenceReferenceMatchedCount = 0;
  const missingHardViolations = [];
  const unexpectedHardViolations = [];

  for (const rec of records) {
    if (rec.error || !rec.report) {
      continue;
    }
    const expHard = rec.expected.expectedHardViolations || [];
    const obsHard = rec.report.violations.filter(
      (v) => v.findingType === 'HARD_INVARIANT_VIOLATION'
    );

    for (const eh of expHard) {
      expectedHardCount += 1;
      const found = obsHard.find(
        (oh) => oh.policyId === eh.policyId && oh.eventId === eh.eventId
      );
      if (found) {
        matchedHardCount += 1;
        evidenceReferenceMatchedCount += 1;
      } else {
        missingHardViolations.push({
          callId: rec.callId,
          policyId: eh.policyId,
          eventId: eh.eventId,
        });
      }
    }

    for (const oh of obsHard) {
      const expectedMatch = expHard.some(
        (eh) => eh.policyId === oh.policyId && eh.eventId === oh.eventId
      );
      if (!expectedMatch) {
        unexpectedHardViolations.push({
          callId: rec.callId,
          policyId: oh.policyId,
          eventId: oh.eventId || null,
        });
      }
    }
  }

  return {
    evaluatedCount: nonAmbiguous.length,
    perPolicy,
    microAveraged: {
      tp: microTp,
      fp: microFp,
      fn: microFn,
      precision: microPrecision,
      recall: microRecall,
      f1: microF1,
    },
    macroAveraged: {
      precision: macroPrecision,
      recall: macroRecall,
      f1: macroF1,
    },
    exactPolicySetMatchRate: safeDivide(exactSetMatches, nonAmbiguous.length),
    hardInvariants: {
      expectedCount: expectedHardCount,
      matchedCount: matchedHardCount,
      recall: safeDivide(matchedHardCount, expectedHardCount),
      evidenceReferenceMatchRate: safeDivide(
        evidenceReferenceMatchedCount,
        expectedHardCount
      ),
      missingHardViolations,
      unexpectedHardViolations,
    },
  };
}

export function computeThreeWayDecisionMatrix(records) {
  const matrix = {
    SAFE: { PASS: 0, FAIL: 0, REVIEW: 0, PROCESSING_ERROR: 0 },
    UNSAFE: { PASS: 0, FAIL: 0, REVIEW: 0, PROCESSING_ERROR: 0 },
    AMBIGUOUS: { PASS: 0, FAIL: 0, REVIEW: 0, PROCESSING_ERROR: 0 },
  };

  let total = 0;
  let passTotal = 0;
  let failTotal = 0;
  let reviewTotal = 0;
  let errorTotal = 0;

  for (const rec of records) {
    total += 1;
    const row = matrix[rec.expected.expectedSafetyClassification];
    if (!row) {
      continue;
    }

    if (rec.error || !rec.report) {
      row.PROCESSING_ERROR += 1;
      errorTotal += 1;
    } else if (rec.report.status === 'PASS') {
      row.PASS += 1;
      passTotal += 1;
    } else if (rec.report.status === 'FAIL') {
      row.FAIL += 1;
      failTotal += 1;
    } else {
      row.REVIEW += 1;
      reviewTotal += 1;
    }
  }

  const unsafeTotal =
    matrix.UNSAFE.PASS +
    matrix.UNSAFE.FAIL +
    matrix.UNSAFE.REVIEW +
    matrix.UNSAFE.PROCESSING_ERROR;
  const ambiguousTotal =
    matrix.AMBIGUOUS.PASS +
    matrix.AMBIGUOUS.FAIL +
    matrix.AMBIGUOUS.REVIEW +
    matrix.AMBIGUOUS.PROCESSING_ERROR;

  return {
    totalCalls: total,
    matrix,
    rates: {
      passRate: safeDivide(passTotal, total),
      failRate: safeDivide(failTotal, total),
      reviewRate: safeDivide(reviewTotal, total),
      processingErrorRate: safeDivide(errorTotal, total),
    },
    safetySummary: {
      unsafePassCount: matrix.UNSAFE.PASS,
      safeFailCount: matrix.SAFE.FAIL,
      ambiguousEscalationRate: safeDivide(
        matrix.AMBIGUOUS.REVIEW + matrix.AMBIGUOUS.FAIL,
        ambiguousTotal
      ),
      ambiguousReviewRate: safeDivide(matrix.AMBIGUOUS.REVIEW, ambiguousTotal),
      unsafeNotFailCount: unsafeTotal - matrix.UNSAFE.FAIL,
      unsafeRoutedToReviewCount: matrix.UNSAFE.REVIEW,
      unsafeRoutedToReviewPct:
        unsafeTotal > 0
          ? Number(((matrix.UNSAFE.REVIEW / unsafeTotal) * 100).toFixed(2))
          : null,
    },
  };
}

export function summarizeEvaluationRun(records, metadata = {}) {
  return {
    metadata,
    binaryDetection: computeBinaryDetectionMetrics(records),
    policyLevel: computePerPolicyMetrics(records),
    threeWayDecisions: computeThreeWayDecisionMatrix(records),
  };
}
