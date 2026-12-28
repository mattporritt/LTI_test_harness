import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { LTI, AGS, SCOPE, jwtSign, publicJwk, oauthSignature } from '../src/protocol.js';
import { harnessClient, captureStoredUrls, checkStoredUrls, formatReport } from '../src/scenarios/stored-urls.js';

const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } });
const secret = 'automated-harness-test-token';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const scopes = [SCOPE.lineitem, SCOPE.score, SCOPE.result];
let harness, platform, base, issuer, temp, platformId, client;
// What the "upgrade" changes about the synthetic platform, and what it holds.
let broken, items, outcome, seen;

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const collection = () => issuer + '/mod/lti/services.php/contexts/7/lineitems?type_id=3';
const itemURL = (id, prefix = '/mod/lti') => `${issuer}${prefix}/services.php/contexts/7/lineitems/${id}/lineitem?type_id=3`;
const outcomesURL = () => issuer + '/mod/lti/service.php';

async function serve(req, res) {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const send = (status, data, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data)); };
  const u = new URL(req.url, issuer);
  seen.push({ method: req.method, path: u.pathname, raw });
  if (u.pathname === '/jwks') return send(200, { keys: [publicJwk(privateKey, 'platform-key')] });
  if (u.pathname === '/token') {
    if (broken.token) return send(broken.token, { error: 'gone' }, { Location: issuer + '/ltix/token.php' });
    const granted = new URLSearchParams(raw).get('scope').split(' ').filter(s => scopes.includes(s) && !(broken.grants === false));
    if (!granted.length) return send(400, { error: 'invalid_scope' });
    return send(200, { access_token: 'token', token_type: 'Bearer', scope: granted.join(' ') });
  }
  if (u.pathname === '/mod/lti/service.php') {
    if (broken.outcomes) return send(broken.outcomes, 'gone', { Location: issuer + '/ltix/service.php' });
    const header = Object.fromEntries([...(req.headers.authorization || '').matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], decodeURIComponent(m[2])]));
    const signed = oauthSignature('POST', outcomesURL(), Object.entries(header), 'consumer-secret') === header.oauth_signature;
    const sourced = raw.match(/<sourcedId>([^<]*)<\/sourcedId>/)?.[1];
    const reply = (code, result = '') => send(200, `<?xml version="1.0"?><imsx_POXEnvelopeResponse><imsx_codeMajor>${code}</imsx_codeMajor>${result}</imsx_POXEnvelopeResponse>`);
    if (!signed || sourced !== '{&quot;data&quot;:1}') return reply('failure');
    const written = raw.match(/<textString>([^<]*)<\/textString>/)?.[1];
    if (written !== undefined) { if (!broken.outcomeWrite) outcome = written; return reply('success'); }
    return reply('success', `<resultScore><textString>${outcome}</textString></resultScore>`);
  }
  const match = u.pathname.match(/^\/mod\/lti\/services\.php\/contexts\/7\/lineitems(?:\/(\w+)\/lineitem)?(\/scores|\/results)?$/);
  if (!match) return send(404, { error: 'unknown' });
  if (!match[1]) { const id = String(items.size + 20); items.set(id, { score: null }); return send(201, { id: itemURL(id), ...JSON.parse(raw) }); }
  const item = items.get(match[1]);
  if (broken.item === match[1]) return send(broken.status, { reason: 'gone' }, { Location: itemURL(match[1], '/ltix') });
  if (!item) return send(404, { reason: 'Grade item does not exist' });
  if (match[2] === '/scores') { if (!broken.scoreWrite) item.score = JSON.parse(raw).scoreGiven; return send(204); }
  const id = itemURL(match[1], broken.prefix);
  if (match[2] === '/results') return send(200, item.score === null ? [] : [{ userId: 'user-1', resultScore: item.score / 2, resultMaximum: 50, scoreOf: id }]);
  return send(200, { id, label: 'Grade', scoreMaximum: 100 });
}

const api = (path, data) => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const form = (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data), redirect: 'manual' });
async function launch13(endpoint = { scope: scopes, lineitems: collection(), lineitem: itemURL('9') }) {
  const r = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, login_hint: 'user-1', client_id: 'client-1' })}`, { redirect: 'manual' });
  const u = new URL(r.headers.get('location'));
  const t = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, aud: 'client-1', sub: 'user-1', iat: t, exp: t + 300, nonce: u.searchParams.get('nonce'), [LTI + 'deployment_id']: 'd1', [LTI + 'version']: '1.3.0', [LTI + 'message_type']: 'LtiResourceLinkRequest', [LTI + 'target_link_uri']: base + '/lti/launch', [LTI + 'roles']: [], [LTI + 'resource_link']: { id: 'link-1' }, [AGS + 'endpoint']: endpoint };
  const done = await form('/lti/launch', { state: u.searchParams.get('state'), id_token: jwtSign(claims, privateKey, 'platform-key') });
  assert.equal(done.status, 303);
  return done.headers.get('location').split('/').pop();
}
async function launch11() {
  const fields = { lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', resource_link_id: 'link-2', user_id: 'user-1', lis_outcome_service_url: outcomesURL(), lis_result_sourcedid: '{"data":1}', oauth_consumer_key: 'key-1', oauth_nonce: randomUUID(), oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0' };
  fields.oauth_signature = oauthSignature('POST', base + '/lti/launch', Object.entries(fields), 'consumer-secret');
  const done = await form('/lti/launch', fields);
  assert.equal(done.status, 303, await done.clone().text());
  return done.headers.get('location').split('/').pop();
}
async function captured() {
  await launch13(); await launch11();
  const result = await captureStoredUrls(client);
  assert.equal(result.passed, true, formatReport(result));
  return result.state;
}
const byKey = result => Object.fromEntries(result.rows.map(row => [row.key, row]));
const failing = result => result.rows.filter(row => !row.works).map(row => row.key);

before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'lti-harness-upgrade-'));
  platform = http.createServer(serve); issuer = await listen(platform);
  const reservation = http.createServer(); base = await listen(reservation); await close(reservation);
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  broken = {}; seen = [];
  platformId = (await (await api('/api/platforms', { name: 'Upgrade platform', issuer, clientId: 'client-1', deploymentIds: ['d1'], authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks' })).json()).id;
  assert.equal((await api('/api/consumers', { name: 'Upgrade consumer', key: 'key-1', secret: 'consumer-secret', serviceOrigins: [issuer] })).status, 201);
  client = harnessClient(base, secret);
});
beforeEach(async () => {
  broken = {}; seen = []; outcome = ''; items = new Map([['9', { score: null }]]);
  harness.store.data.launches = [];
  harness.store.data.platforms[0].tokenUrl = issuer + '/token';
});
after(async () => { await close(harness.server); await close(platform); rmSync(temp, { recursive: true, force: true }); });

test('saves the URLs as received and shows that they still work, without a new launch', async () => {
  const state = await captured();
  assert.deepEqual(state.urls, { activity: itemURL('9'), created: itemURL('21'), outcomes: outcomesURL(), token: issuer + '/token' });
  assert.ok(!JSON.stringify(state).includes(secret) && !JSON.stringify(state).includes('consumer-secret') && !JSON.stringify(state).includes('"data"'));
  const launches = harness.store.data.launches.length;
  const result = await checkStoredUrls(client, state);
  assert.equal(result.passed, true, formatReport(result));
  assert.equal(harness.store.data.launches.length, launches);
  assert.deepEqual(result.rows.map(row => [row.key, row.score]), [['activity', 71], ['created', 72], ['outcomes', 73], ['token', undefined]]);
  assert.ok(!result.rows.some(row => row.movedTo));
  assert.match(formatReport(result), /PASSED/);
});

test('a second "after" run changes the grades again', async () => {
  const state = await captured();
  await checkStoredUrls(client, state);
  const again = byKey(await checkStoredUrls(client, state));
  assert.deepEqual([again.activity.score, again.created.score, again.outcomes.score], [72, 73, 74]);
});

test('a new line item name from the platform is reported, not failed', async () => {
  const state = await captured();
  broken.prefix = '/ltix';
  const result = await checkStoredUrls(client, state);
  assert.equal(result.passed, true);
  assert.equal(byKey(result).activity.movedTo, itemURL('9', '/ltix'));
  assert.equal(byKey(result).activity.url, itemURL('9'));
  assert.match(formatReport(result), /Moved: the platform now names this line item/);
});

for (const [status, expected] of [[303, /redirect refused \(303\)/], [404, /returned 404/]]) {
  test(`a stored line item URL that answers ${status} fails, and only that URL`, async () => {
    const state = await captured();
    Object.assign(broken, { item: '9', status });
    const result = await checkStoredUrls(client, state);
    assert.equal(result.passed, false);
    assert.deepEqual(failing(result), ['activity']);
    assert.match(byKey(result).activity.problem, expected);
    assert.ok(!seen.some(s => s.path.startsWith('/ltix/')), 'The redirect was not followed');
  });
  test(`a stored outcome URL that answers ${status} fails`, async () => {
    const state = await captured();
    broken.outcomes = status;
    assert.deepEqual(failing(await checkStoredUrls(client, state)), ['outcomes']);
  });
  test(`a token URL that answers ${status} fails`, async () => {
    const state = await captured();
    broken.token = status;
    const result = await checkStoredUrls(client, state);
    assert.deepEqual(failing(result), ['activity', 'created', 'token']);
    assert.match(byKey(result).token.problem, new RegExp(String(status)));
  });
}

test('a token URL that issues no tokens fails', async () => {
  const state = await captured();
  broken.grants = false;
  assert.deepEqual(failing(await checkStoredUrls(client, state)), ['activity', 'created', 'token']);
});

test('a score that is accepted but not stored fails the read-back', async () => {
  const state = await captured();
  Object.assign(broken, { scoreWrite: true, outcomeWrite: true });
  const result = await checkStoredUrls(client, state);
  assert.deepEqual(failing(result), ['activity', 'created', 'outcomes']);
  assert.match(byKey(result).activity.problem, /read-back: sent 71 of 100 but read 41/);
  assert.match(byKey(result).outcomes.problem, /read-back: sent 73 of 100 but read 43/);
});

test('a saved URL that no longer matches what the harness holds fails', async () => {
  const state = await captured();
  harness.store.data.platforms[0].tokenUrl = issuer + '/ltix/token.php';
  const result = await checkStoredUrls(client, { ...state, urls: { ...state.urls, activity: itemURL('8') } });
  assert.deepEqual(failing(result).slice(0, 1), ['activity']);
  assert.match(byKey(result).activity.problem, /not the saved URL/);
  assert.match(byKey(result).token.problem, /not the saved URL/);
});

test('refuses missing or unsuitable launches', async () => {
  await assert.rejects(captureStoredUrls(client), /No usable launch: first make an LTI 1.3/);
  const bare = await launch13({ scope: [SCOPE.readonly], lineitems: collection() });
  await assert.rejects(captureStoredUrls(client, { lti13: bare }), /is not an LTI 1.3 resource link launch/);
  await launch13();
  await assert.rejects(captureStoredUrls(client), /No usable launch: first make an LTI 1.1/);
  await assert.rejects(captureStoredUrls(client, { lti13: 'unknown' }), /is not in the harness/);
});

test('refuses a bad state file, and launches that were cleared', async () => {
  const state = await captured();
  for (const bad of [null, {}, { ...state, version: 2 }, { ...state, launches: {} }, { ...state, urls: { ...state.urls, created: '' } }]) {
    await assert.rejects(checkStoredUrls(client, bad), /state file|State file/);
  }
  harness.store.data.launches = [];
  await assert.rejects(checkStoredUrls(client, state), /is not in the harness/);
});

test('a wrong harness token is reported', async () => {
  await assert.rejects(captureStoredUrls(harnessClient(base, 'wrong-token-of-enough-length')), /failed \(401\)/);
});

test('the two scripts run from the command line and exit non-zero on failure', async () => {
  await launch13(); await launch11();
  const state = join(temp, 'state-file.json');
  const script = name => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
  const run = name => new Promise(resolve => {
    const child = spawn(process.execPath, [script(name), '--state', state], { env: { ...process.env, HARNESS_URL: base, HARNESS_TOKEN: secret } });
    let output = ''; child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { output += d; });
    child.on('close', code => resolve({ code, output }));
  });
  broken.outcomes = 404;
  const refused = await run('upgrade-before.js');
  assert.equal(refused.code, 1); assert.match(refused.output, /Nothing was saved/); assert.equal(existsSync(state), false);
  broken.outcomes = undefined;
  const first = await run('upgrade-before.js');
  assert.equal(first.code, 0, first.output);
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).urls.activity, itemURL('9'));
  const second = await run('upgrade-after.js');
  assert.equal(second.code, 0, second.output); assert.match(second.output, /PASSED/);
  Object.assign(broken, { item: '9', status: 404 });
  const third = await run('upgrade-after.js');
  assert.equal(third.code, 1); assert.match(third.output, /FAILS {2}Activity line item/);
});
