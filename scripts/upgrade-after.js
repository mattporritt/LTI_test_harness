// Run after upgrading the platform. Uses the saved URLs without a new launch. See docs/upgrade-test.md.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { harnessClient, checkStoredUrls, formatReport } from '../src/scenarios/stored-urls.js';

const { values } = parseArgs({ options: { state: { type: 'string', default: 'upgrade-state.json' } } });
const { HARNESS_URL: base = 'http://localhost:8080', HARNESS_TOKEN: token } = process.env;

try {
  if (!token) throw new Error('Set HARNESS_TOKEN, and HARNESS_URL if the harness is not at http://localhost:8080');
  const result = await checkStoredUrls(harnessClient(base, token), JSON.parse(readFileSync(values.state, 'utf8')));
  console.log(formatReport(result));
  if (!result.passed) process.exitCode = 1;
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
