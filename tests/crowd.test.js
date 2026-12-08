import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditCrowd} from '../src/release/crowd-audit.js';
import {readReport, verifyCrowdReport, reevaluateReport, verifyReport} from '../src/release/replay.js';
import {formatReport} from '../src/release/report.js';
import {validateScenario} from '../src/lab/scenarios.js';
import {executeCrowd} from '../src/lab/crowd.js';
import {launchBrowser} from '../src/lab/browser-base.js';
import {buildMarket} from '../src/build/artifacts.js';
import {selectOrders, generateOrders} from '../src/market/catalog.js';

let directory;
let report;
let filename;

const lightScenario = {
  name: 'light-browse',
  orderCount: 160,
  actions: ['filter', 'detail'],
  latencyMs: 10,
  samples: 1,
  users: 3,
  detailConcurrency: 4,
  detailDelayMs: 80,
  detailTimeoutMs: 8000,
  userSectors: ['culture', 'industry', 'commerce'],
};

const queueScenario = {
  name: 'queued-detail',
  orderCount: 240,
  actions: ['filter', 'detail'],
  latencyMs: 10,
  samples: 1,
  users: 6,
  detailConcurrency: 2,
  detailDelayMs: 200,
  detailTimeoutMs: 2600,
  userSectors: ['culture', 'industry', 'commerce', 'public'],
};

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crowd-test-'));
  const audited = await auditCrowd({
    scenarios: [lightScenario, queueScenario],
    output: directory,
  });
  report = audited.report;
  filename = path.join(audited.location, 'report.json');
});

after(async () => {
  await fs.rm(directory, {recursive: true, force: true});
});

test('both builds run the same shared-service load with complete user populations', () => {
  assert.equal(report.kind, 'crowd');
  assert.equal(report.results.length, 2);
  const [single, split] = report.results;
  assert.equal(single.kind, 'crowd');
  assert.equal(single.build.variant, 'single');
  assert.equal(split.build.variant, 'split');
  assert.notEqual(single.build.id, split.build.id);
  for (const evidence of report.evidence) {
    assert.equal(evidence.batches.length, 2);
    for (const batch of evidence.batches) {
      const scenario = batch.scenario === 'light-browse' ? lightScenario : queueScenario;
      assert.equal(batch.users.length, scenario.users);
      assert.equal(new Set(batch.users.map(user => user.user)).size, scenario.users);
      assert.equal(batch.load.users, scenario.users);
      assert.equal(batch.load.orderCount, scenario.orderCount);
      assert.equal(batch.load.detailConcurrency, scenario.detailConcurrency);
    }
  }
});

test('light load never queues and every user completes with independent results', () => {
  for (const evidence of report.evidence) {
    const batch = evidence.batches.find(item => item.scenario === 'light-browse');
    assert.equal(batch.gate.capacity, 4);
    assert.equal(batch.gate.maxQueueDepth, 0);
    assert.equal(batch.gate.maxRunning, 3);
    assert.equal(batch.gate.abortedQueued + batch.gate.abortedProcessing, 0);
    const arrivals = batch.history
      .filter(record => record.detailPhase === 'detail')
      .map(record => record.arrivedMs);
    // Parallel arrivals released from a single barrier.
    assert.ok(Math.max(...arrivals) - Math.min(...arrivals) < 500);
    const orders = generateOrders(lightScenario.orderCount);
    for (const [index, user] of batch.users.entries()) {
      assert.equal(user.outcome, 'completed');
      const sector = lightScenario.userSectors[index % lightScenario.userSectors.length];
      assert.equal(user.observed.sector, sector);
      const expected = selectOrders(orders, sector ? {sector} : {});
      assert.equal(user.observed.filtered.count, expected.length);
      assert.deepEqual(user.observed.filtered.ids, expected.slice(0, 30).map(order => order.id));
      assert.equal(user.observed.detailId, expected[0].id);
      const record = user.detailHistory[0];
      assert.equal(record.status, 200);
      assert.equal(record.queued, false);
      assert.equal(record.queueWaitMs, 0);
      assert.ok(record.processingMs >= 70);
      // Perceived latency covers the full processing even without queueing.
      assert.ok(user.durations.detail >= record.processingMs - 1);
      assert.ok(user.serverTransferBytes > 0);
    }
  }
});

test('queued load shows bounded concurrency, queue waits inside perceived latency and no missing user', () => {
  for (const evidence of report.evidence) {
    const batch = evidence.batches.find(item => item.scenario === 'queued-detail');
    assert.equal(batch.gate.capacity, 2);
    assert.ok(batch.gate.maxRunning <= 2);
    assert.ok(batch.gate.maxQueueDepth >= 2);
    assert.equal(batch.users.length, 6);
    const detailRecords = batch.history.filter(record => record.detailPhase === 'detail');
    assert.equal(detailRecords.length, 6);
    const queued = detailRecords.filter(record => record.queued);
    assert.ok(queued.length >= 2);
    for (const user of batch.users) {
      const record = user.detailHistory[0];
      assert.ok(Number.isFinite(user.durations.detail));
      // The waiting portion must be counted in the user's own perceived budget.
      assert.ok(user.durations.detail + 1 >= record.queueWaitMs);
      if (user.outcome === 'completed') {
        assert.equal(record.status, 200);
        assert.equal(user.observed.milestoneRows, 3);
      } else {
        assert.equal(user.outcome, 'timeout');
        assert.equal(record.aborted, true);
        assert.ok(['queued', 'processing'].includes(record.abortStage));
      }
      assert.ok(user.resources.length >= 3);
      assert.ok(user.grouped.startup.dataTransferBytes > 0);
    }
    const sectors = new Set(batch.users.map(user => user.observed.sector));
    assert.ok(sectors.size >= 2);
  }
});

test('timed out users release capacity and gate abort accounting matches the batch', () => {
  for (const evidence of report.evidence) {
    const batch = evidence.batches.find(item => item.scenario === 'queued-detail');
    const timeouts = batch.users.filter(user => user.outcome === 'timeout').length;
    assert.equal(
      batch.gate.abortedQueued + batch.gate.abortedProcessing,
      timeouts,
    );
    assert.equal(batch.gate.running, 0);
    assert.equal(batch.gate.queued, 0);
    // Every timeout user perceived roughly the configured timeout, not zero.
    for (const user of batch.users.filter(item => item.outcome === 'timeout')) {
      assert.ok(user.durations.detail >= queueScenario.detailTimeoutMs - 50);
      assert.ok(user.durations.detail <= queueScenario.detailTimeoutMs + 2000);
    }
  }
});

test('single and split builds share identical load conditions and comparable user observations', () => {
  const [singleEvidence, splitEvidence] = report.evidence;
  for (const [index, singleBatch] of singleEvidence.batches.entries()) {
    const splitBatch = splitEvidence.batches[index];
    assert.equal(singleBatch.scenario, splitBatch.scenario);
    assert.deepEqual(singleBatch.load, splitBatch.load);
    assert.equal(singleBatch.users.length, splitBatch.users.length);
    for (const [userIndex, singleUser] of singleBatch.users.entries()) {
      const splitUser = splitBatch.users[userIndex];
      assert.equal(singleUser.user, splitUser.user);
      assert.equal(singleUser.observed.sector, splitUser.observed.sector);
      assert.deepEqual(singleUser.observed.filtered, splitUser.observed.filtered);
      assert.equal(singleUser.observed.detailId, splitUser.observed.detailId);
      assert.equal(singleUser.outcome, splitUser.outcome);
    }
  }
  assert.ok(report.comparison);
  assert.equal(report.comparison.differences.length, 2);
});

test('crowd report persists evidence and survives verification and budget reevaluation', async () => {
  const parsed = await readReport(filename);
  assert.deepEqual(parsed, report);
  const confirmed = verifyCrowdReport(parsed);
  assert.equal(confirmed.length, 2);
  assert.match(formatReport(parsed), /shared-service community load audit/);
  assert.match(formatReport(parsed), /load: 6 users, 240 orders, capacity 2/);
  const tighter = reevaluateReport(parsed, {detailMs: 0, timedOutUsers: 0, maxQueueDepth: 0});
  assert.equal(tighter.passed, false);
  assert.ok(tighter.results.every(result => !result.passed));
  // Generic entrypoint dispatches to crowd verification automatically.
  assert.equal(verifyReport(parsed).length, 2);
});

test('crowd verification rejects tampered verdicts, missing users and broken timing evidence', () => {
  const forged = structuredClone(report);
  forged.passed = !forged.passed;
  assert.throws(() => verifyCrowdReport(forged), /incorrect crowd verdict/);
  const missingUser = structuredClone(report);
  missingUser.evidence[0].batches[0].users.pop();
  assert.throws(() => verifyCrowdReport(missingUser), /incomplete crowd population|invalid crowd batch/);
  const hiddenQueue = structuredClone(report);
  const target = hiddenQueue.evidence[0].batches.find(item => item.scenario === 'queued-detail');
  const queuedRecord = target.history.find(item => item.queued);
  // Rewrite the raw timestamps so recomputing the decomposition hides the
  // queue wait; the stored per-user snapshot then diverges from shared history.
  queuedRecord.processingStartedMs = queuedRecord.arrivedMs;
  assert.throws(() => verifyCrowdReport(hiddenQueue),
    /timing decomposition|diverged from shared history|capacity|queue/);
  const wrongFilter = structuredClone(report);
  wrongFilter.evidence[1].batches[0].users[0].observed.filtered.count += 1;
  assert.throws(() => verifyCrowdReport(wrongFilter), /filter result mismatch/);
  const badAbortAccounting = structuredClone(report);
  badAbortAccounting.evidence[0].batches[1].gate.abortedProcessing += 1;
  assert.throws(() => verifyCrowdReport(badAbortAccounting), /abort accounting/);
});

test('single-user crowd configuration remains supported and reports one user without queueing', async () => {
  const root = path.join(directory, 'single-user-build');
  const manifest = await buildMarket(root);
  const scenario = validateScenario({
    name: 'solo-crowd',
    orderCount: 96,
    actions: ['filter', 'detail'],
    users: 1,
    detailConcurrency: 2,
    detailDelayMs: 60,
    sector: 'culture',
  });
  const browser = await launchBrowser();
  try {
    const batch = await executeCrowd(browser, root, scenario, 1);
    assert.equal(batch.users.length, 1);
    assert.equal(batch.users[0].user, 'user-01');
    assert.equal(batch.users[0].outcome, 'completed');
    assert.equal(batch.gate.maxQueueDepth, 0);
    assert.equal(batch.buildId, manifest.id);
    assert.equal(batch.users[0].observed.detailId,
      selectOrders(generateOrders(96), {sector: 'culture'})[0].id);
  } finally {
    await browser.close();
  }
});

test('crowd audit rejects scenarios without a detail phase', async () => {
  await assert.rejects(auditCrowd({
    scenarios: [{name: 'filter-only', orderCount: 80, actions: ['filter'], users: 2}],
    output: path.join(directory, 'rejected'),
  }), /needs a detail phase/);
});
