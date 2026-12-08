const allowedSectors = new Set(['culture', 'industry', 'commerce', 'public']);
const allowedActions = new Set(['filter', 'detail', 'compare']);

function number(value, min, max, field, integer = true) {
  if (!(typeof value === 'number' && Number.isFinite(value) &&
      value >= min && value <= max && (!integer || Number.isInteger(value)))) {
    throw new RangeError('invalid scenario ' + field);
  }
  return value;
}

function optionalInteger(value, min, max, field) {
  if (value === undefined || value === null) return null;
  return number(value, min, max, field);
}

export function validateScenario(value) {
  if (!value || typeof value !== 'object' ||
      !/^[a-z][a-z0-9-]{0,49}$/.test(value.name)) {
    throw new Error('invalid scenario name');
  }
  const sector = value.sector ?? '';
  if (sector && !allowedSectors.has(sector)) throw new Error('unknown sector');
  if (!Array.isArray(value.actions) || value.actions.length === 0 ||
      new Set(value.actions).size !== value.actions.length ||
      value.actions.some(action => !allowedActions.has(action))) {
    throw new Error('invalid scenario actions');
  }
  if (value.actions[0] !== 'filter') {
    throw new Error('scenario needs a filter phase first');
  }
  let userSectors;
  if (value.userSectors === undefined) {
    userSectors = sector ? [sector] : [];
  } else if (!Array.isArray(value.userSectors) || value.userSectors.length === 0 ||
             value.userSectors.length > 4 ||
             value.userSectors.some(item => !allowedSectors.has(item)) ||
             new Set(value.userSectors).size !== value.userSectors.length) {
    throw new Error('invalid scenario userSectors');
  } else {
    userSectors = [...value.userSectors];
  }
  return Object.freeze({
    name: value.name,
    orderCount: number(value.orderCount, 8, 12000, 'orderCount'),
    sector,
    actions: [...value.actions],
    latencyMs: number(value.latencyMs ?? 0, 0, 3000, 'latencyMs'),
    bandwidthKbps: number(value.bandwidthKbps ?? 10000, 32, 1000000, 'bandwidthKbps'),
    cpuRate: number(value.cpuRate ?? 1, 1, 8, 'cpuRate', false),
    viewport: {
      width: number(value.viewport?.width ?? 1024, 320, 1920, 'width'),
      height: number(value.viewport?.height ?? 768, 400, 1440, 'height'),
    },
    samples: number(value.samples ?? 1, 1, 5, 'samples'),
    detailDelayMs: number(value.detailDelayMs ?? 0, 0, 3000, 'detailDelayMs'),
    // Shared-service community load parameters.
    users: number(value.users ?? 1, 1, 12, 'users'),
    detailConcurrency: optionalInteger(value.detailConcurrency, 1, 32, 'detailConcurrency'),
    detailTimeoutMs: optionalInteger(value.detailTimeoutMs, 50, 60000, 'detailTimeoutMs'),
    userSectors,
  });
}

// Deterministic per-user filter sector so each browser context keeps an
// independent, verifiable selection when several entrepreneurs browse together.
export function userSector(scenario, userIndex) {
  if (!Array.isArray(scenario.userSectors) || scenario.userSectors.length === 0) {
    return '';
  }
  return scenario.userSectors[userIndex % scenario.userSectors.length];
}

export function validateScenarios(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 12) {
    throw new Error('provide one to twelve scenarios');
  }
  const names = new Set();
  return values.map(value => {
    const result = validateScenario(value);
    if (names.has(result.name)) throw new Error('duplicate scenario name');
    names.add(result.name);
    return result;
  });
}

export const defaultScenarios = [
  {
    name: 'desk-browse',
    orderCount: 240,
    sector: 'culture',
    actions: ['filter', 'detail', 'compare'],
    latencyMs: 20,
    bandwidthKbps: 10000,
    cpuRate: 1,
    samples: 2,
  },
  {
    name: 'mobile-filter',
    orderCount: 1200,
    sector: 'industry',
    actions: ['filter'],
    latencyMs: 90,
    bandwidthKbps: 1800,
    cpuRate: 3,
    viewport: {width: 390, height: 844},
    samples: 2,
  },
];

// Default community acceptance: one light-load batch (capacity exceeds users,
// no queueing) and one contended batch where arrivals must queue.
export const defaultCrowdScenarios = [
  {
    name: 'community-light',
    orderCount: 320,
    actions: ['filter', 'detail'],
    latencyMs: 15,
    bandwidthKbps: 10000,
    samples: 1,
    users: 3,
    detailConcurrency: 4,
    detailDelayMs: 120,
    userSectors: ['culture', 'industry', 'commerce'],
  },
  {
    name: 'community-queue',
    orderCount: 480,
    actions: ['filter', 'detail'],
    latencyMs: 15,
    bandwidthKbps: 10000,
    samples: 1,
    users: 6,
    detailConcurrency: 2,
    detailDelayMs: 240,
    detailTimeoutMs: 2600,
    userSectors: ['culture', 'industry', 'commerce', 'public'],
  },
];
