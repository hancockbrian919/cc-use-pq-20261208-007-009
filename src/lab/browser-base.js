import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';

export const chromiumPath = '/ms-playwright/chromium-1194/chrome-linux/chrome';

export async function launchBrowser() {
  await access(chromiumPath);
  return chromium.launch({
    executablePath: chromiumPath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
    timeout: 15000,
  });
}

export function mustEqual(actual, expected, description) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(description + ': expected ' + JSON.stringify(expected) + ', received ' + JSON.stringify(actual));
  }
}

export async function observeRows(page) {
  const grid = page.locator('#results');
  return {
    count: Number(await grid.getAttribute('data-count')),
    ids: await grid.locator('article').evaluateAll(rows => rows.map(row => row.dataset.order)),
  };
}

export async function configureEmulation(context, page, scenario) {
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.setCacheDisabled', {cacheDisabled: true});
  await session.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: scenario.latencyMs,
    downloadThroughput: scenario.bandwidthKbps * 1000 / 8,
    uploadThroughput: scenario.bandwidthKbps * 1000 / 8,
  });
  await session.send('Emulation.setCPUThrottlingRate', {rate: scenario.cpuRate});
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(5000);
    window.marketLongTasks = [];
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        window.marketLongTasks.push({startTime: entry.startTime, duration: entry.duration});
      }
    }).observe({type: 'longtask', buffered: true});
  });
  return session;
}

export async function collectTrace(page) {
  // Allow observer delivery and painting after the last committed interaction.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return page.evaluate(() => ({
    marks: performance.getEntriesByType('mark').map(entry => ({
      name: entry.name,
      startTime: entry.startTime,
    })),
    resources: performance.getEntriesByType('resource').map(entry => entry.toJSON()),
    navigation: performance.getEntriesByType('navigation')[0].toJSON(),
    longTasks: window.marketLongTasks,
  }));
}

export async function runFilter(page, sector, orders) {
  if (sector) await page.locator('#sector').selectOption(sector);
  await page.locator('#filter').click();
  await page.waitForFunction(() => performance.getEntriesByName('filter-ready').length > 0);
  const {selectOrders} = await import('../market/catalog.js');
  const expected = selectOrders(orders, sector ? {sector} : {});
  const actual = await observeRows(page);
  mustEqual(actual.count, expected.length, 'filtered count');
  mustEqual(actual.ids, expected.slice(0, 30).map(order => order.id), 'filtered identities');
  return actual;
}

export async function openDetail(page, id) {
  await page.locator('[data-detail="' + id + '"]').click();
  await page.waitForFunction(id => document.getElementById('panel').dataset.detailId === id, id);
  const panel = page.locator('#panel');
  mustEqual(await panel.locator('table tr').count(), 3, 'milestones');
  mustEqual(Boolean(await panel.locator('h2').textContent()), true, 'detail heading');
}

// Every request from an independent browser context carries its entrepreneur
// identity so the shared server can attribute queue and processing records.
export async function identityRoute(context, origin, userId) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    return route.continue({headers: {...route.request().headers(), 'x-lab-user': userId}});
  });
}
