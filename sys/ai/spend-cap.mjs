// Per-project daily spend cap beside per-run spend cap (CodeAF pattern #2).
//
// Turns an unexpected provider `402 Insufficient Balance` into a planned stop
// with a clear message naming which cap (run or daily) was reached.

export const DEFAULT_PER_RUN_USD = 5.0;
export const DEFAULT_PER_PROJECT_DAILY_USD = 20.0;

function dayKeyFromMs(ms) {
  const d = new Date(Number(ms) || Date.now());
  return d.toISOString().slice(0, 10);
}

export function createSpendCapTracker({
  perRunUsd = DEFAULT_PER_RUN_USD,
  perProjectDailyUsd = DEFAULT_PER_PROJECT_DAILY_USD,
  now = () => Date.now(),
} = {}) {
  const runCap = Math.max(0, Number(perRunUsd) || 0);
  const dailyCap = Math.max(0, Number(perProjectDailyUsd) || 0);
  const runTotals = new Map();     // runId -> usd
  const dailyTotals = new Map();   // `${projectId}::${YYYY-MM-DD}` -> usd

  function dailyKey(projectId) {
    return `${String(projectId || 'default')}::${dayKeyFromMs(now())}`;
  }

  function spentForRun(runId) {
    return runTotals.get(String(runId || 'default')) || 0;
  }

  function spentToday(projectId) {
    return dailyTotals.get(dailyKey(projectId)) || 0;
  }

  function checkBudget(projectId, runId, estimatedUsd = 0) {
    const est = Math.max(0, Number(estimatedUsd) || 0);
    const rSpent = spentForRun(runId);
    const dSpent = spentToday(projectId);
    const rRem = Math.max(0, Number((runCap - rSpent).toFixed(6)));
    const dRem = Math.max(0, Number((dailyCap - dSpent).toFixed(6)));

    if (runCap > 0 && rSpent + est > runCap + 1e-9) {
      return {
        allowed: false,
        exceeded: 'run',
        spentRunUsd: Number(rSpent.toFixed(6)),
        spentDailyUsd: Number(dSpent.toFixed(6)),
        remainingRunUsd: rRem,
        remainingDailyUsd: dRem,
        reason: `Planned stop: per-run spend cap ($${runCap.toFixed(2)}) would be exceeded (spent $${rSpent.toFixed(4)}, next $${est.toFixed(4)}).`,
      };
    }

    if (dailyCap > 0 && dSpent + est > dailyCap + 1e-9) {
      return {
        allowed: false,
        exceeded: 'daily',
        spentRunUsd: Number(rSpent.toFixed(6)),
        spentDailyUsd: Number(dSpent.toFixed(6)),
        remainingRunUsd: rRem,
        remainingDailyUsd: dRem,
        reason: `Planned stop: daily project spend cap ($${dailyCap.toFixed(2)}) for "${projectId || 'default'}" would be exceeded (spent $${dSpent.toFixed(4)}, next $${est.toFixed(4)}).`,
      };
    }

    return {
      allowed: true,
      exceeded: null,
      spentRunUsd: Number(rSpent.toFixed(6)),
      spentDailyUsd: Number(dSpent.toFixed(6)),
      remainingRunUsd: rRem,
      remainingDailyUsd: dRem,
      reason: '',
    };
  }

  function recordSpend(projectId, runId, costUsd = 0) {
    const c = Math.max(0, Number(costUsd) || 0);
    const rKey = String(runId || 'default');
    const dKey = dailyKey(projectId);
    runTotals.set(rKey, (runTotals.get(rKey) || 0) + c);
    dailyTotals.set(dKey, (dailyTotals.get(dKey) || 0) + c);
    return checkBudget(projectId, runId, 0);
  }

  return Object.freeze({
    perRunUsd: runCap,
    perProjectDailyUsd: dailyCap,
    checkBudget,
    recordSpend,
    spentForRun,
    spentToday,
  });
}
