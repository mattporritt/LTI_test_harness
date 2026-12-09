// Real-platform smoke for LTI 1.1 service message handlers (for example Moodle ltixsource/ltisource plugins).
// Run only against an explicitly selected LTI 1.1 test launch, with the platform's debug display on.
import assert from 'node:assert/strict';
const base = process.env.HARNESS_URL;
const token = process.env.HARNESS_TOKEN;
const id = process.env.LEGACY_LAUNCH_ID;
const messageType = process.env.MESSAGE_TYPE || 'fixture_message';
assert.ok(base && token && id, 'Set HARNESS_URL, HARNESS_TOKEN and LEGACY_LAUNCH_ID for a synthetic LTI 1.1 launch');
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const launch = await (await fetch(`${base}/api/launches/${id}`, { headers })).json();
assert.equal(launch.version, '1.1', 'LEGACY_LAUNCH_ID must be an LTI 1.1 launch');
const r = await fetch(`${base}/api/launches/${id}/actions`, { method: 'POST', headers, body: JSON.stringify({ action: 'pox-message', messageType }) });
const result = await r.json();
assert.equal(r.status, 200, JSON.stringify(result));
assert.equal(result.success, true, `Platform returned HTTP ${result.status}: ${result.body?.slice(0, 300)}`);
assert.equal(result.clean, true, `Response is not clean: ${result.problems?.join('; ')}`);
// A platform-side error (for example a missing class) is still a clean POX response, so check the status too.
if (process.env.ALLOW_FAILURE !== 'true') assert.notEqual(result.codeMajor, 'failure', `Platform reported failure: ${result.description}`);
console.log(JSON.stringify({ launch: id, messageType, status: result.status, clean: result.clean, codeMajor: result.codeMajor, bodyBytes: result.body.length }, null, 2));
