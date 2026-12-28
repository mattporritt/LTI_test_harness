// Run before upgrading the platform, after one LTI 1.3 and one LTI 1.1 launch. See docs/upgrade-test.md.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { harnessClient, captureStoredUrls, formatReport } from '../src/scenarios/stored-urls.js';

const { values } = parseArgs({ options: { state: { type: 'string', default: 'upgrade-state.json' }, launch13: { type: 'string' }, launch11: { type: 'string' } } });
const { HARNESS_URL: base = 'http://localhost:8080', HARNESS_TOKEN: token } = process.env;

try {
  if (!token) throw new Error('Set HARNESS_TOKEN, and HARNESS_URL if the harness is not at http://localhost:8080');
  const result = await captureStoredUrls(harnessClient(base, token), { lti13: values.launch13, lti11: values.launch11 });
  console.log(formatReport(result));
  console.log(`LTI 1.3 launch ${result.state.launches.lti13}, LTI 1.1 launch ${result.state.launches.lti11}`);
  if (result.passed) {
    writeFileSync(values.state, JSON.stringify(result.state, null, 2) + '\n');
    console.log(`Saved ${values.state}. Upgrade the platform, then run scripts/upgrade-after.js.`);
  } else {
    console.log('Nothing was saved. Fix the failures before upgrading.');
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
