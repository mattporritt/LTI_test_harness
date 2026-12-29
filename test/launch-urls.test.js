import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { LTI, DL, jwtSign, jwtParts, publicJwk, oauthSignature } from '../src/protocol.js';

const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' }, redirect: 'manual' });
const secret = 'automated-harness-test-token';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
let harness, platform, base, issuer, temp, registered, nonces = 0;

const api = (path, data, method = 'POST') => fetch(base + path, { method, headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
const form = (path, data, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...headers }, body: new URLSearchParams(data) });
const paths = data => api('/api/launch-paths', data, 'PUT');
async function refused(r, pattern, status = 400) {
  assert.equal(r.status, status);
  assert.match((await r.json()).error, pattern);
}
const login = target => fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, login_hint: 'user-1', client_id: 'client-1', ...(target === undefined ? {} : { target_link_uri: target }) })}`, { headers: { Accept: 'application/json' } });
async function begin(target, type = 'LtiResourceLinkRequest', changes = {}) {
  const r = await login(target);
  assert.equal(r.status, 302, await r.text());
  const auth = new URL(r.headers.get('location'));
  const t = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, aud: 'client-1', sub: 'user-1', iat: t, exp: t + 300, nonce: auth.searchParams.get('nonce'), [LTI + 'deployment_id']: 'deployment-1', [LTI + 'version']: '1.3.0', [LTI + 'message_type']: type, [LTI + 'target_link_uri']: target, [LTI + 'roles']: [], [LTI + 'resource_link']: { id: 'resource-1' }, ...changes };
  return { redirect: auth.searchParams.get('redirect_uri'), data: { state: auth.searchParams.get('state'), id_token: jwtSign(claims, privateKey, 'platform-key') } };
}
const callback = (url, data) => form(url.slice(base.length), data);
async function recorded(r) {
  assert.equal(r.status, 303, await r.text());
  return (await api(`/api/launches/${r.headers.get('location').split('/').pop()}`, undefined, 'GET')).json();
}
async function launch(target, type, changes) {
  const { redirect, data } = await begin(target, type, changes);
  return { redirect, ...await recorded(await callback(redirect, data)) };
}
function signed(path, changes = {}) {
  const input = { lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', resource_link_id: '1', oauth_consumer_key: 'legacy-key', oauth_nonce: `launch-${++nonces}`, oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0', ...changes };
  input.oauth_signature = oauthSignature('POST', base + path, Object.entries(input), 'shared-secret');
  return input;
}

before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'lti-harness-launch-urls-'));
  platform = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [publicJwk(privateKey, 'platform-key')] }));
    if (req.url === '/discovery') return res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks', registration_endpoint: issuer + '/register', response_types_supported: ['id_token'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['private_key_jwt'], 'https://purl.imsglobal.org/spec/lti-platform-configuration': { product_family_code: 'test' } }));
    if (req.url === '/register') { registered = JSON.parse(raw); res.writeHead(201); return res.end(JSON.stringify({ client_id: 'dynamic-client' })); }
    res.writeHead(404); res.end('{}');
  });
  issuer = await listen(platform);
  const reservation = http.createServer(); base = await listen(reservation); await close(reservation);
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  assert.equal((await api('/api/platforms', { name: 'Test', issuer, clientId: 'client-1', deploymentIds: ['deployment-1'], authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks' })).status, 201);
  assert.equal((await api('/api/consumers', { name: 'Legacy', key: 'legacy-key', secret: 'shared-secret' })).status, 201);
});
after(async () => { await close(harness.server); await close(platform); rmSync(temp, { recursive: true, force: true }); });

test('by default only /lti/launch is registered', async () => {
  assert.deepEqual(await (await api('/api/launch-paths', undefined, 'GET')).json(), { names: [], contentSelection: null, launchUrls: [base + '/lti/launch'], contentSelectionUrl: base + '/lti/launch' });
  await refused(await login(base + '/lti/launch/reading'), /Unregistered target_link_uri/);
  assert.equal((await callback(base + '/lti/launch/reading', signed('/lti/launch/reading'))).status, 404);
});

test('a query string is accepted, kept out of redirect_uri and recorded', async () => {
  const target = base + '/lti/launch?unit=2&name=a%20b';
  const l = await launch(target);
  assert.equal(l.redirect, base + '/lti/launch');
  assert.deepEqual(l.launch, { url: target, name: null, query: 'unit=2&name=a%20b' });
  assert.equal(l.claims[LTI + 'target_link_uri'], target);
});

test('two activities with different URLs under one tool both launch', async () => {
  assert.equal((await paths({ names: ['reading', 'quiz_2'] })).status, 200);
  const first = await launch(base + '/lti/launch/reading');
  const second = await launch(base + '/lti/launch/quiz_2?level=3', 'LtiResourceLinkRequest', { [LTI + 'resource_link']: { id: 'resource-2' } });
  assert.equal(first.redirect, base + '/lti/launch/reading');
  assert.deepEqual(first.launch, { url: base + '/lti/launch/reading', name: 'reading', query: '' });
  assert.equal(second.redirect, base + '/lti/launch/quiz_2');
  assert.deepEqual(second.launch, { url: base + '/lti/launch/quiz_2?level=3', name: 'quiz_2', query: 'level=3' });
  const session = await (await fetch(`${base}/session/${second.id}`)).text();
  assert.ok(session.includes(`Launch URL: <code>${base}/lti/launch/quiz_2?level=3</code>`));
  const admin = await (await api('/admin', undefined, 'GET')).text();
  assert.match(admin, /· quiz_2 · \?level=3/);
});

test('unregistered and malformed URLs are still refused', async () => {
  for (const target of [
    base + '/lti/launch/other', base + '/lti/launch/', base + '/lti/launch/reading/', base + '/lti/launch/Reading',
    base + '/lti/launchx', base + '/lti/launch/reading/../quiz_2', base + '/lti/launch/%72eading', base + '/lti/login',
    base + '/lti/launch#part', base + '/lti/launch?a=1#part', base + '/lti/launch?a=' + 'x'.repeat(2000),
    'https://elsewhere.example/lti/launch', base.replace('127.0.0.1', 'localhost') + '/lti/launch', 'not a URL',
  ]) await refused(await login(target), /Unregistered target_link_uri/);
});

test('the callback must use the URL from the login, and the claim must match it', async () => {
  const wrongPath = await begin(base + '/lti/launch/reading');
  await refused(await callback(base + '/lti/launch', wrongPath.data), /different URL/);
  await refused(await callback(base + '/lti/launch/reading', wrongPath.data), /state/);
  const wrongClaim = await begin(base + '/lti/launch?unit=2', 'LtiResourceLinkRequest', { [LTI + 'target_link_uri']: base + '/lti/launch?unit=3' });
  await refused(await callback(wrongClaim.redirect, wrongClaim.data), /Target link mismatch/);
});

test('a login without target_link_uri uses /lti/launch', async () => {
  const r = await login(undefined);
  assert.equal(new URL(r.headers.get('location')).searchParams.get('redirect_uri'), base + '/lti/launch');
});

test('LTI 1.1 launches work on a named path and record the URL', async () => {
  const path = '/lti/launch/reading?unit=2';
  // As RFC 5849 requires, the query is signed from the URL and is not repeated in the body.
  const l = await recorded(await callback(base + path, signed(path)));
  assert.deepEqual(l.launch, { url: base + path, name: 'reading', query: 'unit=2' });
  await refused(await callback(base + path, signed('/lti/launch/reading')), /Invalid OAuth signature/);
});

test('bad launch path settings change nothing', async () => {
  const before = await (await api('/api/launch-paths', undefined, 'GET')).json();
  for (const [input, pattern] of [
    [{ names: ['a/b'] }, /Launch names/], [{ names: ['..'] }, /Launch names/], [{ names: [''] }, /Launch names/],
    [{ names: ['x'.repeat(51)] }, /Launch names/], [{ names: [1] }, /Launch names/], [{ names: 5 }, /Launch names/],
    [{ names: Array.from({ length: 11 }, (_, i) => `n${i}`) }, /At most 10/], [{ contentSelection: 'missing' }, /contentSelection/],
    [{ names: [], contentSelection: 'reading' }, /contentSelection/], [{ name: 'reading' }, /Unknown field/],
  ]) await refused(await paths(input), pattern);
  assert.deepEqual(await (await api('/api/launch-paths', undefined, 'GET')).json(), before);
  assert.equal((await fetch(base + '/api/launch-paths', { headers: { Accept: 'application/json' } })).status, 401);
});

test('a separate content selection URL is advertised and takes a Deep Linking launch', async () => {
  assert.equal((await paths({ names: ['reading', 'select'], contentSelection: 'select' })).status, 200);
  const info = await (await api('/registration', undefined, 'GET')).json();
  assert.deepEqual(info.redirect_uris, [base + '/lti/launch', base + '/lti/launch/reading', base + '/lti/launch/select']);
  assert.equal(info.target_link_uri, base + '/lti/launch');
  assert.equal(info.deep_linking_uri, base + '/lti/launch/select');
  // A name in use for content selection cannot be removed by itself.
  await refused(await paths({ names: ['reading'] }), /contentSelection/);
  const l = await launch(base + '/lti/launch/select', 'LtiDeepLinkingRequest', { [LTI + 'resource_link']: undefined, [DL + 'deep_linking_settings']: { accept_types: ['ltiResourceLink'], deep_link_return_url: issuer + '/return' } });
  assert.equal(l.launch.name, 'select');
  const r = await (await api(`/api/launches/${l.id}/actions`, { action: 'deep-link' })).json();
  assert.equal(jwtParts(r.JWT).claims[DL + 'content_items'][0].url, base + '/lti/launch');
});

test('dynamic registration sends every redirect URI and the content selection URL', async () => {
  const link = await (await api('/api/registration-links', { origins: [issuer] })).json();
  const confirm = await fetch(`${link.url}?${new URLSearchParams({ openid_configuration: issuer + '/discovery' })}`);
  assert.equal(confirm.status, 200);
  // A change after the confirmation page does not alter what the operator confirmed.
  assert.equal((await paths({ names: ['reading', 'select', 'later'] })).status, 200);
  const done = await fetch(link.url, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(done.status, 200, await done.text());
  assert.deepEqual(registered.redirect_uris, [base + '/lti/launch', base + '/lti/launch/reading', base + '/lti/launch/select']);
  const tool = registered['https://purl.imsglobal.org/spec/lti-tool-configuration'];
  assert.equal(tool.target_link_uri, base + '/lti/launch');
  assert.deepEqual(tool.messages.map(m => m.target_link_uri), [base + '/lti/launch/select', base + '/lti/launch']);
});

test('the admin form saves launch paths and refuses other origins', async () => {
  const basic = { Authorization: 'Basic ' + Buffer.from(`admin:${secret}`).toString('base64') };
  assert.equal((await form('/admin/launch-paths', { names: ' a, b ,a', contentSelection: 'b' }, { ...basic, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await form('/admin/launch-paths', { names: ' a, b ,a', contentSelection: 'b' }, basic)).status, 303);
  const saved = await (await api('/api/launch-paths', undefined, 'GET')).json();
  assert.deepEqual([saved.names, saved.contentSelection], [['a', 'b'], 'b']);
  assert.equal((await form('/admin/launch-paths', { names: '', contentSelection: '' }, basic)).status, 303);
  assert.deepEqual((await (await api('/api/launch-paths', undefined, 'GET')).json()).launchUrls, [base + '/lti/launch']);
  await refused(await login(base + '/lti/launch/a'), /Unregistered target_link_uri/);
});

test('a state file from before launch paths still loads, and a pending login completes', async () => {
  const waiting = await begin(base + '/lti/launch');
  const file = join(temp, 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  delete state.launchPaths;
  for (const pending of Object.values(state.pending)) delete pending.redirect;
  for (const l of state.launches) delete l.launch;
  writeFileSync(file, JSON.stringify(state));
  const port = Number(new URL(base).port);
  await close(harness.server);
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp });
  await new Promise(resolve => harness.server.listen(port, '127.0.0.1', resolve));
  const l = await recorded(await callback(waiting.redirect, waiting.data));
  assert.equal(l.launch.url, base + '/lti/launch');
  const old = (await (await api('/api/launches', undefined, 'GET')).json())[0];
  assert.equal((await fetch(`${base}/session/${old.id}`)).status, 200);
  assert.equal((await api('/admin', undefined, 'GET')).status, 200);
});
