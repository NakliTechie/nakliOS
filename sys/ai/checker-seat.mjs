// Checker seat landing contract (CodeAF pattern #1).
//
// `review` holds the checker seat that alone may refuse a landing even when the
// automated verify gate passed. Work lands only when both the gate passes and
// the checker approves; otherwise it waits for owner acceptance.

export function evaluateLanding({
  gateResult = { ok: false },
  reviewResult = null,
  requireCheckerApproval = true,
} = {}) {
  if (!gateResult || gateResult.ok !== true) {
    return {
      canLand: false,
      status: 'blocked',
      reason: 'gate-failed',
      message: 'Verification gate failed; changes cannot land.',
      findings: [],
    };
  }

  if (requireCheckerApproval) {
    if (!reviewResult || typeof reviewResult !== 'object') {
      return {
        canLand: false,
        status: 'awaiting-checker',
        reason: 'checker-missing',
        message: 'Checker seat (`review`) has not reported yet.',
        findings: [],
      };
    }
    const verdict = String(reviewResult.verdict || '').toLowerCase();
    const findings = Array.isArray(reviewResult.findings) ? reviewResult.findings : [];
    if (verdict !== 'approve') {
      return {
        canLand: false,
        status: 'awaiting-owner',
        reason: 'checker-refused',
        message: reviewResult.summary || `Checker seat refused landing (${findings.length} finding(s)).`,
        findings,
      };
    }
  }

  return {
    canLand: true,
    status: 'landed',
    reason: 'approved',
    message: 'Gate passed and checker seat approved.',
    findings: [],
  };
}

/**
 * Measure the CodeAF kill line over a batch of evaluated runs:
 *   kill line = checker refuses nothing the gate did not already catch.
 * `runs`: [{ gateOk: boolean, checkerRefused: boolean, realDefect: boolean }]
 */
export function checkerRefusalStats(runs = []) {
  const list = Array.isArray(runs) ? runs : [];
  let gatePassedCheckerRefused = 0;
  let caughtMissedDefects = 0;
  let falseRefusals = 0;

  for (const r of list) {
    if (r && r.gateOk && r.checkerRefused) {
      gatePassedCheckerRefused++;
      if (r.realDefect) caughtMissedDefects++;
      else falseRefusals++;
    }
  }

  return {
    totalRuns: list.length,
    gatePassedCheckerRefused,
    caughtMissedDefects,
    falseRefusals,
    killLineTriggered: caughtMissedDefects === 0,
  };
}
