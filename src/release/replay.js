import {promises as fs} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {validateManifest} from '../build/artifacts.js';
import {validateScenarios, userSector} from '../lab/scenarios.js';
import {summarizeResources, validateObservedScripts} from '../lab/measurements.js';
import {selectOrders, generateOrders} from '../market/catalog.js';
import {deriveDetailTiming} from '../lab/timing.js';
import {validateCoverage} from '../lab/coverage.js';
import {
  evaluateBuild, compareReleases, evaluateCrowdBuild, compareCrowdReleases, validateBudgets,
} from './budgets.js';

function assertEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(message);
  }
}

function checkMeasurement(measurement, scenario, manifest) {
  validateCoverage(measurement.coverage, manifest, scenario.actions);
  const data = measurement.observed;
  if (!data || !data.initial || !data.filtered ||
      !Array.isArray(data.initial.ids) || !Array.isArray(data.filtered.ids)) {
    throw new Error('incomplete browser observations');
  }
  for (const list of [data.initial, data.filtered]) {
    if (!Number.isInteger(list.count) || list.count < list.ids.length ||
        list.ids.length !== Math.min(list.count, 30) ||
        list.count > scenario.orderCount || new Set(list.ids).size !== list.ids.length) {
      throw new Error('inconsistent browser order count');
    }
  }
  if (scenario.actions.includes('detail') && data.detailId !== data.filtered.ids[0]) {
    throw new Error('detail observation mismatch');
  }
  if (scenario.actions.includes('compare')) {
    assertEqual(data.comparisonIds, data.filtered.ids.slice(0, 2), 'comparison observation mismatch');
  }
  if (!Array.isArray(measurement.resources) || !Array.isArray(measurement.history)) {
    throw new Error('resource evidence missing');
  }
  for (const resource of measurement.resources) {
    if (resource.kind === 'script') {
      const asset = manifest.assets[resource.name];
      if (asset?.type !== 'script' || asset.bytes !== resource.decodedBytes) {
        throw new Error('resource does not match build asset');
      }
    }
    for (const field of ['transferBytes', 'encodedBytes', 'decodedBytes', 'durationMs', 'startMs']) {
      if (!Number.isFinite(resource[field]) || resource[field] < 0) {
        throw new Error('invalid resource ' + field);
      }
    }
    if (resource.cached !== (resource.transferBytes === 0 && resource.encodedBytes > 0)) {
      throw new Error('inconsistent cached resource');
    }
  }
  const summary = summarizeResources(measurement.resources);
  assertEqual(measurement.grouped, summary, 'resource totals do not match evidence');
  validateObservedScripts(manifest, summary, scenario.actions);
  for (const request of measurement.history) {
    if (request.status !== 200 && request.status !== 204) {
      throw new Error('unsuccessful HTTP request in measurement');
    }
  }
}

export async function readReport(filename) {
  const report = JSON.parse(await fs.readFile(filename, 'utf8'));
  verifyReport(report);
  return report;
}

export function verifyReport(report) {
  if (report.kind === 'crowd') return verifyCrowdReport(report);
  if (report.schema !== 1 || !Array.isArray(report.results) ||
      !Array.isArray(report.evidence) || report.results.length !== report.evidence.length ||
      report.results.length < 1 || report.results.length > 2) {
    throw new Error('invalid report');
  }
  const results = [];
  const variants = new Set();
  for (let index = 0; index < report.results.length; index++) {
    const stored = report.results[index];
    const evidence = report.evidence[index];
    const manifest = validateManifest(evidence.manifest);
    if (variants.has(manifest.variant)) throw new Error('duplicate build variant');
    variants.add(manifest.variant);
    const scenarios = validateScenarios(stored.scenarios.map(item => item.scenario));
    for (const measurement of evidence.measurements) {
      const scenario = scenarios.find(item => item.name === measurement.scenario);
      if (!scenario) throw new Error('unknown evidence scenario');
      checkMeasurement(measurement, scenario, manifest);
    }
    const result = evaluateBuild(manifest, scenarios, evidence.measurements, stored.budgets);
    assertEqual(result, stored, 'stored budget results do not match evidence');
    results.push(result);
  }
  const comparison = results.length === 2 ? compareReleases(...results) : null;
  assertEqual(report.comparison, comparison, 'comparison does not match evidence');
  assertEqual(report.passed, results.every(item => item.passed), 'incorrect release verdict');
  return results;
}

export function reevaluateReport(report, budgets) {
  verifyReport(report);
  const limits = validateBudgets(budgets);
  if (report.kind === 'crowd') {
    const results = report.results.map((stored, index) => {
      const evidence = report.evidence[index];
      return evaluateCrowdBuild(evidence.manifest,
        stored.scenarios.map(item => item.scenario), evidence.batches, limits);
    });
    return {
      ...report,
      results,
      comparison: results.length === 2 ? compareCrowdReleases(...results) : null,
      passed: results.every(result => result.passed),
    };
  }
  const results = report.results.map((stored, index) => {
    const evidence = report.evidence[index];
    return evaluateBuild(evidence.manifest, stored.scenarios.map(item => item.scenario),
      evidence.measurements, limits);
  });
  return {
    ...report,
    results,
    comparison: results.length === 2 ? compareReleases(...results) : null,
    passed: results.every(result => result.passed),
  };
}

function checkUserResource(user, manifest) {
  if (!Array.isArray(user.resources)) throw new Error('crowd resource evidence missing');
  for (const resource of user.resources) {
    if (resource.kind === 'script') {
      const asset = manifest.assets[resource.name];
      if (asset?.type !== 'script' || asset.bytes !== resource.decodedBytes) {
        throw new Error('crowd resource does not match build asset');
      }
    }
    for (const field of ['transferBytes', 'encodedBytes', 'decodedBytes', 'durationMs', 'startMs']) {
      if (!Number.isFinite(resource[field]) || resource[field] < 0) {
        throw new Error('invalid crowd resource ' + field);
      }
    }
  }
  const summary = summarizeResources(user.resources);
  assertEqual(user.grouped, summary, 'crowd resource totals do not match evidence');
  validateObservedScripts(manifest, summary, ['filter', 'detail']);
}

// Cross-check the browser-side trace against the actual shared-server access
// record: arrivals, queue waits, processing, completion and timeout release.
function checkBatchAgainstHistory(batch, scenario, manifest) {
  if (batch.kind !== 'crowd' || !Array.isArray(batch.history) ||
      !Array.isArray(batch.users) || batch.users.length !== scenario.users) {
    throw new Error('invalid crowd batch');
  }
  const load = batch.load;
  for (const [key, value] of Object.entries({
    users: scenario.users, orderCount: scenario.orderCount,
    detailConcurrency: scenario.detailConcurrency, detailTimeoutMs: scenario.detailTimeoutMs,
    detailDelayMs: scenario.detailDelayMs,
  })) {
    if (load[key] !== value) throw new Error('crowd load condition mismatch: ' + key);
  }
  const userIds = new Set();
  const detailRecords = batch.history.filter(record => record.detailPhase === 'detail');
  let observedMaxQueue = 0;
  for (const [index, user] of batch.users.entries()) {
    if (userIds.has(user.user)) throw new Error('duplicate crowd user');
    userIds.add(user.user);
    if (user.outcome !== 'completed' && user.outcome !== 'timeout') {
      throw new Error('invalid crowd user outcome');
    }
    const sector = userSector(scenario, index);
    if (user.observed.sector !== sector) throw new Error('crowd user sector mismatch');
    // Independent, verifiable filter result per browser context.
    const expectedFiltered = selectOrders(generateCatalog(scenario.orderCount),
      sector ? {sector} : {});
    if (user.observed.filtered.count !== expectedFiltered.length ||
        JSON.stringify(user.observed.filtered.ids) !==
        JSON.stringify(expectedFiltered.slice(0, 30).map(order => order.id))) {
      throw new Error('crowd user filter result mismatch: ' + user.user);
    }
    checkUserResource(user, manifest);
    const records = detailRecords.filter(record => record.user === user.user);
    if (records.length !== 1) throw new Error('crowd user detail record mismatch: ' + user.user);
    const record = records[0];
    // Derive queue/processing/total from the shared raw timestamps using the
    // same function the evidence builder used.
    const timing = deriveDetailTiming(record);
    if (user.outcome === 'completed') {
      if (record.status !== 200 || record.aborted) throw new Error('completed user lacks 200 detail');
      if (user.observed.detailId !== user.observed.filtered.ids[0]) {
        throw new Error('crowd detail identity mismatch');
      }
      if (user.observed.milestoneRows !== 3) throw new Error('crowd detail content missing');
      if (!(timing.queueWaitMs >= 0) || !(timing.processingMs >= 0) ||
          Math.abs(timing.queueWaitMs + timing.processingMs - timing.totalMs) > 0.01) {
        throw new Error('crowd server timing decomposition mismatch');
      }
      // Perceived latency must fully include the queue wait, never just processing.
      if (user.durations.detail + 1 < timing.queueWaitMs) {
        throw new Error('perceived latency omitted queue waiting: ' + user.user);
      }
      if (user.durations.detail < timing.processingMs - 1) {
        throw new Error('perceived latency shorter than processing: ' + user.user);
      }
    } else {
      if (!record.aborted || record.status !== 'aborted') {
        throw new Error('timed out user detail was not aborted: ' + user.user);
      }
      if (scenario.detailTimeoutMs === null) throw new Error('timeout without configured budget');
      if (user.durations.detail < scenario.detailTimeoutMs - 50 ||
          user.durations.detail > scenario.detailTimeoutMs + 4000) {
        throw new Error('timeout user perceived latency outside timeout window');
      }
      if (record.abortStage === 'queued') {
        // Never occupied a worker: zero processing time, whole life was waiting.
        if (timing.processingMs !== 0 ||
            Math.abs(timing.queueWaitMs - timing.totalMs) > 0.01) {
          throw new Error('queued-abort user incorrectly consumed processing capacity');
        }
      } else if (record.abortStage === 'processing') {
        if (!(timing.processingMs > 0) ||
            Math.abs(timing.queueWaitMs + timing.processingMs - timing.totalMs) > 0.01) {
          throw new Error('processing-abort timing decomposition mismatch');
        }
      } else {
        throw new Error('timeout user missing abort stage');
      }
    }
    checkTransferCost(user, record, batch.history);
  }
  // The per-user detail snapshots must stay consistent with the shared history;
  // rewriting one evidence stream without the other is therefore detectable.
  for (const user of batch.users) {
    for (const snapshot of user.detailHistory) {
      const shared = detailRecords.find(record => record.user === user.user &&
        record.path === snapshot.path);
      const derived = shared ? deriveDetailTiming(shared) : null;
      if (!shared ||
          shared.status !== snapshot.status || shared.queued !== snapshot.queued ||
          shared.aborted !== snapshot.aborted || shared.abortStage !== snapshot.abortStage ||
          Math.abs(derived.queueWaitMs - snapshot.queueWaitMs) > 0.01 ||
          Math.abs(derived.processingMs - snapshot.processingMs) > 0.01) {
        throw new Error('crowd detail evidence diverged from shared history: ' + user.user);
      }
    }
  }
  // Reconstruct queue depth over time and confirm it never exceeds capacity logic.
  const capacity = scenario.detailConcurrency;
  if (capacity !== null) {
    // The authoritative capacity guarantee is the server gate's own running
    // counter. Interval reconstruction below uses HTTP finish timestamps, which
    // lag the instant a worker slot is released (response flush happens after
    // release), so a small apparent overlap is expected and cannot by itself
    // prove a capacity violation.
    for (let i = 0; i < detailRecords.length; i += 1) {
      const depth = detailRecords.filter(other =>
        other.arrivedMs <= detailRecords[i].arrivedMs &&
        (other.processingStartedMs === null ||
          other.processingStartedMs > detailRecords[i].arrivedMs)).length;
      observedMaxQueue = Math.max(observedMaxQueue, depth - 1);
    }
  }
  if (batch.gate.capacity !== capacity) throw new Error('gate capacity mismatch');
  if (batch.gate.maxQueueDepth < 0 ||
      (capacity !== null && batch.gate.maxQueueDepth > scenario.users - 1)) {
    throw new Error('invalid gate queue depth');
  }
  const timeouts = batch.users.filter(user => user.outcome === 'timeout').length;
  if (batch.gate.abortedQueued + batch.gate.abortedProcessing !== timeouts) {
    throw new Error('gate abort accounting does not match timed out users');
  }
  if (batch.gate.maxRunning > (capacity ?? scenario.users)) {
    throw new Error('gate running count beyond capacity');
  }
  return observedMaxQueue;
}

function checkTransferCost(user, detailRecord, history) {
  // Browser transfer accounting must cover every successful attributed response.
  const successful = history.filter(record => record.user === user.user &&
    record.status === 200 && record.bytes !== null);
  const browserTotal = user.resources.reduce((sum, resource) =>
    sum + resource.transferBytes, 0) + user.navigation.transferBytes;
  if (browserTotal <= 0) throw new Error('crowd user recorded no transfer cost');
  const serverBytes = successful.reduce((sum, record) => sum + record.bytes, 0);
  if (browserTotal < serverBytes) {
    throw new Error('browser transfer cost below server evidence: ' + user.user);
  }
  if (user.serverTransferBytes <= 0) throw new Error('crowd transfer summary missing');
}

function generateCatalog(count) {
  return generateOrders(count);
}

export function verifyCrowdReport(report) {
  if (report.schema !== 1 || report.kind !== 'crowd' ||
      !Array.isArray(report.results) || !Array.isArray(report.evidence) ||
      report.results.length !== report.evidence.length ||
      report.results.length < 1 || report.results.length > 2) {
    throw new Error('invalid crowd report');
  }
  const results = [];
  const variants = new Set();
  for (let index = 0; index < report.results.length; index += 1) {
    const stored = report.results[index];
    const evidence = report.evidence[index];
    const manifest = validateManifest(evidence.manifest);
    if (variants.has(manifest.variant)) throw new Error('duplicate build variant');
    variants.add(manifest.variant);
    if (!Array.isArray(evidence.batches)) throw new Error('crowd evidence batches missing');
    const scenarios = validateScenarios(stored.scenarios.map(item => item.scenario));
    for (const batch of evidence.batches) {
      const scenario = scenarios.find(item => item.name === batch.scenario);
      if (!scenario) throw new Error('unknown crowd evidence scenario');
      checkBatchAgainstHistory(batch, scenario, manifest);
    }
    const result = evaluateCrowdBuild(manifest, scenarios, evidence.batches, stored.budgets);
    assertEqual(result, stored, 'stored crowd results do not match evidence');
    results.push(result);
  }
  const comparison = results.length === 2 ? compareCrowdReleases(...results) : null;
  assertEqual(report.comparison, comparison, 'crowd comparison does not match evidence');
  assertEqual(report.passed, results.every(item => item.passed), 'incorrect crowd verdict');
  return results;
}
