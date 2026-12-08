import os from 'node:os';
import path from 'node:path';
import {promises as fs} from 'node:fs';
import {buildMarket} from '../build/artifacts.js';
import {launchBrowser} from '../lab/browser-base.js';
import {executeCrowd} from '../lab/crowd.js';
import {validateScenarios} from '../lab/scenarios.js';
import {validateBudgets, evaluateCrowdBuild, compareCrowdReleases} from './budgets.js';
import {saveReport} from './report.js';

// Community load audit: every entrepreneur is an independent browser context
// while all contexts hit the same bounded local service per build.
export async function auditCrowd({scenarios, budgets, variants = ['single', 'split'], output}) {
  scenarios = validateScenarios(scenarios);
  for (const scenario of scenarios) {
    if (!scenario.actions.includes('detail')) {
      throw new Error('crowd scenario ' + scenario.name + ' needs a detail phase');
    }
  }
  budgets = validateBudgets(budgets);
  if (!variants.length || variants.length > 2 ||
      new Set(variants).size !== variants.length ||
      variants.some(variant => !['single', 'split'].includes(variant))) {
    throw new Error('invalid audit variants');
  }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'crowd-audit-'));
  let browser;
  try {
    const builds = [];
    for (const variant of variants) {
      const root = path.join(temp, variant);
      builds.push({root, manifest: await buildMarket(root, variant), batches: []});
    }
    browser = await launchBrowser();
    // Same scenario ordering and sample numbering across builds so identical
    // load conditions can be compared directly.
    for (const scenario of scenarios) {
      for (let sample = 1; sample <= scenario.samples; sample += 1) {
        for (const build of builds) {
          build.batches.push(await executeCrowd(browser, build.root, scenario, sample));
        }
      }
    }
    const results = builds.map(build =>
      evaluateCrowdBuild(build.manifest, scenarios, build.batches, budgets));
    const report = {
      schema: 1,
      kind: 'crowd',
      createdAt: new Date().toISOString(),
      results,
      evidence: builds.map(build => ({manifest: build.manifest, batches: build.batches})),
      comparison: results.length === 2 ? compareCrowdReleases(...results) : null,
      passed: results.every(result => result.passed),
    };
    const location = await saveReport(output, report);
    return {report, location};
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await fs.rm(temp, {recursive: true, force: true});
    }
  }
}
