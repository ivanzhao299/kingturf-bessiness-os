import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { manifestSha256 } from './verify-evidence.mjs';

const requiredEnvironment = [
  'MVP_JOURNEY_COMMIT_SHA',
  'MVP_JOURNEY_RUN_ID',
  'MVP_JOURNEY_API_DIGEST',
  'MVP_JOURNEY_WEB_DIGEST',
  'MVP_JOURNEY_REPORT_PATH',
];

function parseCase(attachment) {
  if (attachment.name !== 'mvp-journey-case.json' || !attachment.body) return null;
  try {
    return JSON.parse(attachment.body.toString('utf8'));
  } catch {
    return null;
  }
}

export default class JourneyEvidenceReporter {
  journeys = [];

  onTestEnd(test, result) {
    const evidence = result.attachments.map(parseCase).find(Boolean);
    if (!evidence) return;
    this.journeys.push({
      journeyId: evidence.journeyId,
      viewportId: evidence.viewportId,
      innerWidth: evidence.innerWidth,
      innerHeight: evidence.innerHeight,
      status: result.status === 'passed' && evidence.status === 'passed' ? 'passed' : 'failed',
      steps: evidence.steps,
    });
  }

  onEnd() {
    for (const name of requiredEnvironment) {
      if (!process.env[name]) throw new Error(`missing ${name}; refusing to emit unbound evidence`);
    }
    const reportPath = process.env.MVP_JOURNEY_REPORT_PATH;
    const report = {
      schemaVersion: 1,
      suiteId: process.env.MVP_JOURNEY_SUITE_ID ?? 'm0-governance-smoke',
      candidate: {
        commitSha: process.env.MVP_JOURNEY_COMMIT_SHA,
        runId: process.env.MVP_JOURNEY_RUN_ID,
        apiDigest: process.env.MVP_JOURNEY_API_DIGEST,
        webDigest: process.env.MVP_JOURNEY_WEB_DIGEST,
        manifestSha256,
      },
      journeys: this.journeys,
    };
    mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  }
}
