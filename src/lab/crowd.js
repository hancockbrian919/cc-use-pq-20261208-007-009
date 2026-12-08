import {serveBuild} from './server.js';
import {userSector} from './scenarios.js';
import {selectOrders} from '../market/catalog.js';
import {
  launchBrowser, mustEqual, observeRows, configureEmulation,
  collectTrace, runFilter, openDetail, identityRoute,
} from './browser-base.js';
import {classifyResources, summarizeResources, summarizeLongTasks} from './measurements.js';
import {deriveDetailTiming} from './timing.js';

function markTime(marks, name) {
  const entry = marks.find(item => item.name === name);
  return entry ? entry.startTime : null;
}

// One entrepreneur: an isolated browser context against the shared server.
async function runUser(browser, server, scenario, userIndex, phaseBarrier) {
  const userId = 'user-' + String(userIndex + 1).padStart(2, '0');
  const sector = userSector(scenario, userIndex);
  const context = await browser.newContext({viewport: scenario.viewport, serviceWorkers: 'block'});
  const timeline = [];
  const startedAt = performance.now();
  let outcome = 'error';
  try {
    await identityRoute(context, server.origin, userId);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await configureEmulation(context, page, scenario);
    if (scenario.detailTimeoutMs) {
      await page.addInitScript(value => {
        window.MARKET_DETAIL_TIMEOUT_MS = value;
      }, scenario.detailTimeoutMs);
    }
    const navigation = await page.goto(server.origin, {waitUntil: 'domcontentloaded'});
    mustEqual(navigation.status(), 200, userId + ' navigation status');
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    const initial = await observeRows(page);
    const expectedInitial = selectOrders(server.orders, {});
    mustEqual(initial.count, expectedInitial.length, userId + ' initial count');
    mustEqual(initial.ids, expectedInitial.slice(0, 30).map(order => order.id),
      userId + ' initial identities');

    // Each entrepreneur keeps an independent filter selection.
    const filtered = await runFilter(page, sector, server.orders);
    const expectedFiltered = selectOrders(server.orders, sector ? {sector} : {});
    mustEqual(filtered.count, expectedFiltered.length, userId + ' filtered count');

    // Barrier: everyone reaches this point, then the detail clicks are released
    // together so arrivals at the bounded service are genuinely parallel.
    await phaseBarrier();
    const detailId = filtered.ids[0];
    if (!detailId) throw new Error(userId + ' filter returned no orders');
    const detailClickAt = performance.now();
    await page.locator('[data-detail="' + detailId + '"]').click();
    const result = await Promise.race([
      page.waitForFunction(id => document.getElementById('panel').dataset.detailId === id, detailId)
        .then(() => 'completed'),
      page.waitForFunction(() => performance.getEntriesByName('detail-timeout').length > 0)
        .then(() => 'timeout'),
    ]);
    const finishedAt = performance.now();
    outcome = result;
    const raw = await collectTrace(page);
    const detailStart = markTime(raw.marks, 'detail-start');
    const detailReady = markTime(raw.marks, 'detail-ready');
    const detailTimeout = markTime(raw.marks, 'detail-timeout');
    // Separate filter and detail phases so the split build's lazily imported
    // detail chunk is classified into the detail phase, not the filter phase.
    const boundaries = [
      {phase: 'filter', at: markTime(raw.marks, 'filter-start') ?? 0},
      {phase: 'detail', at: detailStart ?? Number.POSITIVE_INFINITY},
    ];
    const resources = classifyResources(raw.resources, server.origin, server.manifest, boundaries);
    const grouped = summarizeResources(resources);
    // Perceived latency spans the click until the user gets either the detail
    // or their timeout. Queue waiting is therefore fully included.
    const perceivedDetailMs = (outcome === 'completed' ? detailReady : detailTimeout) - detailStart;
    if (!(perceivedDetailMs > 0)) throw new Error(userId + ' missing detail timing marks');
    const longTasks = summarizeLongTasks(raw.longTasks, boundaries);
    const observed = {
      initial,
      filtered,
      sector,
      detailId,
      detailOutcome: outcome,
      heading: outcome === 'completed' ? await page.locator('#panel h2').textContent() : null,
      milestoneRows: outcome === 'completed' ? await page.locator('#panel table tr').count() : 0,
    };
    if (outcome === 'completed') {
      mustEqual(observed.milestoneRows, 3, userId + ' milestones');
    }
    timeline.push({
      user: userId,
      index: userIndex,
      sector,
      outcome,
      detailId,
      clickAtMs: detailClickAt - startedAt,
      perceivedDetailMs,
      browserVersion: browser.version(),
      durations: {
        startup: markTime(raw.marks, 'market-ready'),
        filter: markTime(raw.marks, 'filter-ready') - markTime(raw.marks, 'filter-start'),
        detail: perceivedDetailMs,
      },
      navigation: {
        domContentLoaded: raw.navigation.domContentLoadedEventEnd,
        responseEnd: raw.navigation.responseEnd,
        transferBytes: raw.navigation.transferSize,
      },
      resources,
      grouped,
      longTasks,
      observed,
      pageErrors,
      finishedAtMs: finishedAt - startedAt,
    });
  } finally {
    await context.close();
  }
  return timeline[0];
}

// Resolves once all participants have arrived; then releases them together.
function barrier(expected) {
  let arrived = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  return async () => {
    arrived += 1;
    if (arrived === expected) release();
    await gate;
  };
}

export async function executeCrowd(browser, root, scenario, sample) {
  const server = await serveBuild(root, scenario);
  const batchStartedAt = performance.now();
  try {
    const phaseBarrier = barrier(scenario.users);
    const tasks = [];
    for (let index = 0; index < scenario.users; index += 1) {
      tasks.push(runUser(browser, server, scenario, index, phaseBarrier)
        .catch(error => ({user: 'user-' + String(index + 1).padStart(2, '0'), index, error: error.message})));
    }
    const users = await Promise.all(tasks);
    for (const user of users) {
      if (user.error) throw new Error(user.user + ' failed: ' + user.error);
    }
    const gateSnapshot = server.gate.snapshot();
    return buildCrowdMeasurement({
      users: users.sort((a, b) => a.index - b.index),
      history: server.history,
      manifest: server.manifest,
      origin: server.origin,
      scenario,
      sample,
      browserVersion: browser.version(),
      gateSnapshot,
      batchStartedAt,
    });
  } finally {
    await server.close();
  }
}

function detailRecordsFor(history, userId) {
  return history.filter(record => record.user === userId && record.detailPhase === 'detail')
    .map(record => ({
      path: record.path,
      status: record.status,
      aborted: record.aborted,
      abortStage: record.abortStage,
      queued: record.queued,
      waited: record.waited,
      arrivedMs: record.arrivedMs,
      processingStartedMs: record.processingStartedMs,
      finishedMs: record.finishedMs,
      ...deriveDetailTiming(record),
      bytes: record.bytes,
    }));
}

export function buildCrowdMeasurement({
  users, history, manifest, origin, scenario, sample, browserVersion, gateSnapshot, batchStartedAt,
}) {
  const richHistory = history.map(record => ({
    path: record.path,
    method: record.method,
    status: record.status,
    user: record.user,
    bytes: record.bytes,
    aborted: record.aborted,
    abortStage: record.abortStage,
    detailPhase: record.detailPhase,
    queued: record.queued,
    waited: record.waited,
    arrivedMs: record.arrivedMs - batchStartedAt,
    processingStartedMs: record.processingStartedMs === null
      ? null : record.processingStartedMs - batchStartedAt,
    finishedMs: record.finishedMs === null ? null : record.finishedMs - batchStartedAt,
    elapsedMs: record.finishedMs === null ? null : record.finishedMs - record.arrivedMs,
  }));
  const userResults = users.map(user => {
    const detailHistory = detailRecordsFor(richHistory, user.user);
    return {
      ...user,
      detailHistory,
      serverTransferBytes: user.resources
        .filter(resource => resource.transferBytes > 0)
        .reduce((sum, resource) => sum + resource.transferBytes, 0),
    };
  });
  return {
    schema: 1,
    kind: 'crowd',
    buildId: manifest.id,
    variant: manifest.variant,
    scenario: scenario.name,
    sample,
    browserVersion,
    load: {
      users: scenario.users,
      orderCount: scenario.orderCount,
      detailConcurrency: scenario.detailConcurrency,
      detailTimeoutMs: scenario.detailTimeoutMs,
      detailDelayMs: scenario.detailDelayMs,
      latencyMs: scenario.latencyMs,
      bandwidthKbps: scenario.bandwidthKbps,
      userSectors: scenario.userSectors,
    },
    gate: gateSnapshot,
    users: userResults,
    history: richHistory,
  };
}
