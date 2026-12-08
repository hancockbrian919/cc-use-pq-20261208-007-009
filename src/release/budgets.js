import {buildSummary} from '../build/artifacts.js';

export const defaultBudgets = {
  initialGzipBytes: 16000,
  totalScriptBytes: 60000,
  startupMs: 5500,
  filterMs: 700,
  detailMs: 3000,
  compareMs: 1200,
  startupTransferBytes: 700000,
  blockingMs: 700,
  queueWaitMs: 3000,
  maxQueueDepth: 12,
  timedOutUsers: 0,
};

const units = {
  initialGzipBytes: 'bytes',
  totalScriptBytes: 'bytes',
  startupMs: 'ms',
  filterMs: 'ms',
  detailMs: 'ms',
  compareMs: 'ms',
  startupTransferBytes: 'bytes',
  blockingMs: 'ms',
  queueWaitMs: 'ms',
  maxQueueDepth: 'requests',
  timedOutUsers: 'users',
};

export function validateBudgets(input = {}) {
  const budgets = {...defaultBudgets, ...input};
  for (const [key, value] of Object.entries(budgets)) {
    if (!Object.hasOwn(units, key) || !Number.isFinite(value) || value < 0) {
      throw new Error('invalid budget ' + key);
    }
  }
  return budgets;
}

export function percentile(values, fraction) {
  if (!values.length || fraction <= 0 || fraction > 1 ||
      values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('invalid percentile input');
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function summarize(values) {
  return {
    count: values.length,
    min: Math.min(...values),
    median: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    max: Math.max(...values),
  };
}

function check(key, actual, budgets) {
  const limit = budgets[key];
  return {
    metric: key,
    unit: units[key],
    actual,
    limit,
    passed: actual <= limit,
    excess: Math.max(0, actual - limit),
  };
}

export function aggregateScenario(scenario, measurements, buildId, budgets) {
  const seen = new Set();
  let version;
  for (const measurement of measurements) {
    if (measurement.buildId !== buildId || measurement.scenario !== scenario.name ||
        !Number.isInteger(measurement.sample) || measurement.sample < 1 ||
        measurement.sample > scenario.samples || seen.has(measurement.sample)) {
      throw new Error('sample identity mismatch');
    }
    seen.add(measurement.sample);
    if (version && version !== measurement.browserVersion) throw new Error('mixed browser versions');
    version = measurement.browserVersion;
    const actions = Object.keys(measurement.durations);
    if (JSON.stringify(actions) !== JSON.stringify(['startup', ...scenario.actions])) {
      throw new Error('sample actions mismatch');
    }
  }
  if (seen.size !== scenario.samples) throw new Error('incomplete sample population');
  const metrics = {};
  for (const phase of ['startup', ...scenario.actions]) {
    metrics[phase + 'Ms'] = summarize(measurements.map(item => item.durations[phase]));
  }
  metrics.startupTransferBytes = summarize(measurements.map(item =>
    item.navigation.transferBytes + item.grouped.startup.transferBytes));
  metrics.blockingMs = summarize(measurements.map(item => Object.values(item.longTasks)
    .reduce((sum, phase) => sum + phase.blockingMs, 0)));
  const checks = Object.entries(metrics).map(([key, summary]) => check(key, summary.p90, budgets));
  return {
    scenario,
    browserVersion: version,
    metrics,
    checks,
    passed: checks.every(result => result.passed),
  };
}

export function evaluateBuild(manifest, scenarios, measurements, input) {
  const budgets = validateBudgets(input);
  const build = buildSummary(manifest);
  const assetChecks = [
    check('initialGzipBytes', build.initialGzipBytes, budgets),
    check('totalScriptBytes', build.totalScriptBytes, budgets),
  ];
  const names = new Set(scenarios.map(scenario => scenario.name));
  if (measurements.some(item => !names.has(item.scenario))) throw new Error('unexpected scenario');
  const summaries = scenarios.map(scenario => aggregateScenario(
    scenario,
    measurements.filter(item => item.scenario === scenario.name),
    manifest.id,
    budgets,
  ));
  return {
    build,
    budgets,
    assetChecks,
    scenarios: summaries,
    passed: assetChecks.every(item => item.passed) && summaries.every(item => item.passed),
  };
}

function crowdSummarize(values) {
  return {
    count: values.length,
    min: Math.min(...values),
    median: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    max: Math.max(...values),
  };
}

// Aggregate one shared-server batch. Perceived detail time (including queue
// waiting) is the user-facing figure checked against the detail budget.
export function aggregateCrowdScenario(scenario, batches, buildId, budgets) {
  const seen = new Set();
  let version;
  for (const batch of batches) {
    if (batch.buildId !== buildId || batch.scenario !== scenario.name ||
        !Number.isInteger(batch.sample) || batch.sample < 1 ||
        batch.sample > scenario.samples || seen.has(batch.sample)) {
      throw new Error('crowd sample identity mismatch');
    }
    seen.add(batch.sample);
    if (version && version !== batch.browserVersion) throw new Error('mixed browser versions');
    version = batch.browserVersion;
    if (batch.users.length !== scenario.users) throw new Error('incomplete crowd population');
    const identities = new Set(batch.users.map(user => user.user));
    if (identities.size !== scenario.users) throw new Error('duplicate crowd user identity');
  }
  if (seen.size !== scenario.samples) throw new Error('incomplete crowd sample population');
  const allUsers = batches.flatMap(batch => batch.users);
  const perceived = allUsers.map(user => user.durations.detail);
  const startup = allUsers.map(user => user.durations.startup);
  const filter = allUsers.map(user => user.durations.filter);
  const blocking = allUsers.map(user => Object.values(user.longTasks)
    .reduce((sum, phase) => sum + phase.blockingMs, 0));
  const startupTransfer = allUsers.map(user =>
    user.navigation.transferBytes + user.grouped.startup.transferBytes);
  const queueWaits = allUsers.flatMap(user => user.detailHistory
    .map(record => record.queueWaitMs).filter(value => value !== null));
  const metrics = {
    startupMs: crowdSummarize(startup),
    filterMs: crowdSummarize(filter),
    detailMs: crowdSummarize(perceived),
    startupTransferBytes: crowdSummarize(startupTransfer),
    blockingMs: crowdSummarize(blocking),
    queueWaitMs: queueWaits.length ? crowdSummarize(queueWaits) : emptySummary(),
  };
  const checks = Object.entries(metrics).map(([key, summary]) => check(key, summary.p90, budgets));
  const maxQueueDepth = Math.max(...batches.map(batch => batch.gate.maxQueueDepth));
  const timedOutUsers = batches.reduce(
    (sum, batch) => sum + batch.users.filter(user => user.outcome === 'timeout').length, 0);
  checks.push(check('maxQueueDepth', maxQueueDepth, budgets));
  checks.push(check('timedOutUsers', timedOutUsers, budgets));
  return {
    scenario,
    browserVersion: version,
    load: batches[0].load,
    metrics,
    checks,
    maxQueueDepth,
    timedOutUsers,
    passed: checks.every(item => item.passed),
  };
}

function emptySummary() {
  return {count: 0, min: 0, median: 0, p90: 0, max: 0};
}

export function evaluateCrowdBuild(manifest, scenarios, batches, input) {
  const budgets = validateBudgets(input);
  const build = buildSummary(manifest);
  const assetChecks = [
    check('initialGzipBytes', build.initialGzipBytes, budgets),
    check('totalScriptBytes', build.totalScriptBytes, budgets),
  ];
  const names = new Set(scenarios.map(scenario => scenario.name));
  if (batches.some(batch => !names.has(batch.scenario))) throw new Error('unexpected crowd scenario');
  const summaries = scenarios.map(scenario => aggregateCrowdScenario(
    scenario,
    batches.filter(batch => batch.scenario === scenario.name),
    manifest.id,
    budgets,
  ));
  return {
    kind: 'crowd',
    build,
    budgets,
    assetChecks,
    scenarios: summaries,
    passed: assetChecks.every(item => item.passed) && summaries.every(item => item.passed),
  };
}

export function compareCrowdReleases(left, right) {
  if (left.scenarios.length !== right.scenarios.length) {
    throw new Error('incomparable crowd scenario sets');
  }
  const differences = left.scenarios.map((baseline, index) => {
    const candidate = right.scenarios[index];
    if (JSON.stringify(baseline.scenario) !== JSON.stringify(candidate.scenario) ||
        JSON.stringify(baseline.load) !== JSON.stringify(candidate.load) ||
        baseline.browserVersion !== candidate.browserVersion) {
      throw new Error('incomparable crowd scenario, load or browser');
    }
    const p90Delta = {};
    for (const [key, summary] of Object.entries(baseline.metrics)) {
      p90Delta[key] = candidate.metrics[key].p90 - summary.p90;
    }
    return {name: baseline.scenario.name, p90Delta};
  });
  return {
    baseline: left.build.id,
    candidate: right.build.id,
    initialGzipDelta: right.build.initialGzipBytes - left.build.initialGzipBytes,
    totalScriptDelta: right.build.totalScriptBytes - left.build.totalScriptBytes,
    differences,
  };
}

export function compareReleases(left, right) {
  if (left.scenarios.length !== right.scenarios.length) {
    throw new Error('incomparable scenario sets');
  }
  const differences = left.scenarios.map((baseline, index) => {
    const candidate = right.scenarios[index];
    if (JSON.stringify(baseline.scenario) !== JSON.stringify(candidate.scenario) ||
        baseline.browserVersion !== candidate.browserVersion) {
      throw new Error('incomparable scenario or browser');
    }
    const metrics = {};
    for (const [key, summary] of Object.entries(baseline.metrics)) {
      metrics[key] = candidate.metrics[key].p90 - summary.p90;
    }
    return {name: baseline.scenario.name, p90Delta: metrics};
  });
  return {
    baseline: left.build.id,
    candidate: right.build.id,
    initialGzipDelta: right.build.initialGzipBytes - left.build.initialGzipBytes,
    totalScriptDelta: right.build.totalScriptBytes - left.build.totalScriptBytes,
    differences,
  };
}
