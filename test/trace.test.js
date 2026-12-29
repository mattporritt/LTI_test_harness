import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { LTI, AGS, SCOPE, jwtSign, publicJwk, oauthSignature } from '../src/protocol.js';
import { trimTrace, MAX_TOKEN_ENTRIES, MAX_REFUSALS, MAX_KEYSET_REQUESTS } from '../src/trace.js';

const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } });
const secret = 'automated-harness-test-token';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const ACCESS_TOKEN = 'service-access-token-value';
const COOKIE = 'session-cookie-value';
const CONSUMER_SECRET = 'consumer-shared-secret';

let platform, issuer;
let mode = {};
const sent = []; // Every credential that travelled, so that none may be found in saved data.

async function start(options = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'lti-harness-trace-'));
  const reservation = http.createServer(); const base = await listen(reservation); await close(reservation);
  const harness = createHarness({ baseUrl: base, token: secret, dataDir: temp, ...options });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  const api = (path, data, method = data ? 'POST' : 'GET') => fetch(base + path, { method, headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const form = (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(data), redirect: 'manual' });
  const platformRecord = await (await api('/api/platforms', { name: 'Trace platform', issuer, clientId: 'client-1', deploymentIds: ['deployment-1'], authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks' })).json();
  assert.ok(platformRecord.id);
  assert.equal((await api('/api/consumers', { name: 'Consumer', key: 'consumer-key', secret: CONSUMER_SECRET, serviceOrigins: [issuer] })).status, 201);
  const login = async (changes = {}, key = privateKey) => {
    const r = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, client_id: 'client-1', login_hint: '42', lti_message_hint: 'hint', target_link_uri: base + '/lti/launch' })}`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    const u = new URL(r.headers.get('location'));
    const t = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: 'client-1', sub: 'user-1', name: 'Unverified Person', iat: t, exp: t + 300, nonce: u.searchParams.get('nonce'), [LTI + 'deployment_id']: 'deployment-1', [LTI + 'version']: '1.3.0', [LTI + 'message_type']: 'LtiResourceLinkRequest', [LTI + 'target_link_uri']: base + '/lti/launch', [LTI + 'roles']: [], [LTI + 'resource_link']: { id: 'resource-1' }, [AGS + 'endpoint']: { scope: [SCOPE.lineitem], lineitems: issuer + '/lineitems' }, ...changes };
    const data = { state: u.searchParams.get('state'), id_token: jwtSign(claims, key, 'platform-key') };
    sent.push(data.id_token, data.id_token.split('.')[2]);
    return data;
  };
  const launch = async () => {
    const r = await form('/lti/launch', await login());
    assert.equal(r.status, 303);
    return r.headers.get('location').split('/').pop();
  };
  const read = async id => (await api(`/api/launches/${id}`)).json();
  const lineitems = (id, extra = {}) => api(`/api/launches/${id}/actions`, { action: 'lineitems', ...extra });
  const tokenStep = async id => (await read(id)).trace.filter(s => s.type === 'token-request').at(-1);
  const refusals = async () => (await api('/api/refused-launches')).json();
  const state = () => readFileSync(join(temp, 'state.json'), 'utf8');
  const stop = async () => { await close(harness.server); rmSync(temp, { recursive: true, force: true }); };
  return { temp, base, harness, api, form, login, launch, read, lineitems, tokenStep, refusals, state, stop };
}

let h;
before(async () => {
  platform = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Set-Cookie', `MoodleSession=${COOKIE}; path=/`);
    if (req.url === '/jwks') {
      if (mode.jwks === 404) { res.writeHead(404); return res.end('No keyset here'); }
      if (mode.jwks === 'text') return res.end('Notice: not JSON');
      return res.end(JSON.stringify({ keys: [publicJwk(privateKey, 'platform-key')] }));
    }
    if (req.url === '/token') {
      const assertion = new URLSearchParams(raw).get('client_assertion');
      sent.push(assertion, assertion.split('.')[2]);
      if (mode.token === 'refuse') { res.writeHead(400, { 'WWW-Authenticate': 'Bearer error="invalid_client"' }); return res.end(JSON.stringify({ error: 'invalid_client' })); }
      // A debug page that repeats the request.
      if (mode.token === 'echo') { res.writeHead(500, { 'X-Echo': assertion }); return res.end(`<pre>${raw} ${assertion} Bearer ${ACCESS_TOKEN}</pre>`); }
      if (mode.token === 'redirect') { res.writeHead(302, { Location: issuer + '/elsewhere' }); return res.end('moved'); }
      if (mode.token === 'drop') return req.socket.destroy();
      if (mode.token === 'notice') return res.end(`Notice: debugging {"access_token" : "${ACCESS_TOKEN}", "token_type" : "Bearer"}`);
      if (mode.token === 'type') return res.end(JSON.stringify({ access_token: ACCESS_TOKEN, token_type: 'mac' }));
      return res.end(JSON.stringify({ access_token: ACCESS_TOKEN, token_type: 'Bearer', scope: SCOPE.lineitem }));
    }
    res.end('[]');
  });
  issuer = await listen(platform);
  h = await start();
});
beforeEach(() => { mode = {}; });
after(async () => { await h.stop(); await close(platform); });

test('a launch records the login, authentication request, keyset download and token request', async () => {
  const id = await h.launch();
  let l = await h.read(id);
  assert.deepEqual(l.trace.map(s => s.type), ['login-request', 'authentication-request', 'keyset-download']);
  const [login, auth, keyset] = l.trace;
  assert.equal(login.direction, 'received');
  assert.equal(login.parameters.login_hint, '42');
  assert.equal(auth.url, issuer + '/auth');
  assert.equal(auth.parameters.redirect_uri, h.base + '/lti/launch');
  assert.deepEqual([keyset.url, keyset.status, keyset.headers['set-cookie'], keyset.body], [issuer + '/jwks', 200, '[redacted]', undefined]);

  assert.equal((await h.lineitems(id)).status, 200);
  const step = await h.tokenStep(id);
  assert.deepEqual([step.url, step.method, step.status, step.scope, step.grantedScope], [issuer + '/token', 'POST', 200, SCOPE.lineitem, SCOPE.lineitem]);
  assert.equal(step.clientId, 'client-1');
  assert.equal(step.headers['set-cookie'], '[redacted]');
  assert.equal(step.body, undefined);
  assert.equal(step.error, undefined);
  const page = await (await fetch(`${h.base}/session/${id}`)).text();
  assert.match(page, /Login, keyset and token requests/);
  assert.match(page, /token-request/);
});

test('a refused token request keeps the URL, status, headers and error body', async () => {
  const id = await h.launch();
  mode.token = 'refuse';
  assert.equal((await h.lineitems(id)).status, 502);
  const step = await h.tokenStep(id);
  assert.deepEqual([step.url, step.status, step.error], [issuer + '/token', 400, 'Upstream HTTP 400']);
  assert.equal(step.headers['www-authenticate'], 'Bearer error="invalid_client"');
  assert.deepEqual(JSON.parse(step.body), { error: 'invalid_client' });
  // With an overridden scope the refusal is a result, and is traced the same way.
  assert.equal((await h.lineitems(id, { scope: SCOPE.score })).status, 200);
  assert.deepEqual([(await h.tokenStep(id)).status, (await h.tokenStep(id)).scope], [400, SCOPE.score]);
  assert.match(await (await fetch(`${h.base}/session/${id}`)).text(), /<details open><summary>Login, keyset and token requests/);
});

test('token requests that redirect, drop or return a bad token are traced', async () => {
  const id = await h.launch();
  mode.token = 'redirect';
  assert.equal((await h.lineitems(id)).status, 502);
  let step = await h.tokenStep(id);
  assert.deepEqual([step.status, step.headers.location, step.body], [302, issuer + '/elsewhere', 'moved']);
  assert.match(step.error, /redirect refused/);

  mode.token = 'drop';
  assert.ok((await h.lineitems(id)).status >= 500);
  step = await h.tokenStep(id);
  assert.equal(step.status, undefined);
  assert.ok(step.error);

  mode.token = 'notice';
  assert.equal((await h.lineitems(id)).status, 502);
  step = await h.tokenStep(id);
  assert.equal(step.error, 'Upstream returned invalid JSON');
  assert.match(step.body, /^Notice: debugging .*"access_token" : "\[redacted\]"/);

  mode.token = 'type';
  assert.equal((await h.lineitems(id)).status, 502);
  step = await h.tokenStep(id);
  assert.equal(step.error, 'Invalid platform token response');
  assert.match(step.body, /"access_token":"\[redacted\]"/);
});

test('a failed keyset download refuses the launch with its status and body', async () => {
  const count = (await (await h.api('/api/launches')).json()).length;
  for (const [jwks, status, body, reason] of [[404, 404, 'No keyset here', /Upstream HTTP 404/], ['text', 200, 'Notice: not JSON', /invalid JSON/]]) {
    mode.jwks = jwks;
    assert.equal((await h.form('/lti/launch', await h.login())).status, 502);
    const refused = (await h.refusals()).at(-1);
    assert.match(refused.reason, reason);
    assert.deepEqual([refused.stage, refused.version, refused.status], ['launch', '1.3', 502]);
    const step = refused.trace.find(s => s.type === 'keyset-download');
    assert.deepEqual([step.url, step.status, step.body], [issuer + '/jwks', status, body]);
  }
  assert.equal((await (await h.api('/api/launches')).json()).length, count);
});

test('refused logins and launches appear in the API with their reason', async () => {
  const refused = async (request, status, reason, stage = 'launch') => {
    const r = await request();
    assert.equal(r.status, status);
    const last = (await h.refusals()).at(-1);
    assert.match(last.reason, reason);
    assert.deepEqual([last.stage, last.status], [stage, status]);
    return last;
  };
  await refused(() => h.form('/lti/login', { iss: 'https://unknown.example', login_hint: '1' }), 400, /Unknown or ambiguous issuer/, 'login');
  await refused(() => h.form('/lti/login', { iss: issuer }), 400, /Missing login_hint/, 'login');
  await refused(() => h.form('/lti/login', { iss: issuer, login_hint: '1', target_link_uri: 'https://elsewhere.example/' }), 400, /Unregistered target_link_uri/, 'login');
  await refused(() => h.form('/lti/launch', { state: 'unknown', id_token: 'not-a-token' }), 400, /state/);
  await refused(async () => h.form('/lti/launch', await h.login({ nonce: 'wrong' })), 400, /Nonce mismatch/);
  const signature = await refused(async () => h.form('/lti/launch', await h.login({}, otherKey)), 400, /Invalid JWT signature/);
  assert.deepEqual(signature.trace.map(s => s.type), ['login-request', 'authentication-request', 'launch-request', 'keyset-download']);
  assert.deepEqual(signature.trace[2].idTokenHeader, { alg: 'RS256', kid: 'platform-key' });
  // Claims that were not accepted are not kept.
  assert.doesNotMatch(JSON.stringify(signature), /Unverified Person/);
  const deployment = await refused(async () => h.form('/lti/launch', await h.login({ [LTI + 'deployment_id']: 'other' })), 400, /Deployment mismatch/);
  assert.ok(deployment.platformId);
  const platformError = await refused(async () => h.form('/lti/launch', { state: (await h.login()).state, error: 'access_denied', error_description: 'Not allowed' }), 400, /Platform refused authentication: access_denied/);
  assert.equal(platformError.trace.at(-1).parameters.error_description, 'Not allowed');

  const fields = { lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', resource_link_id: '7', oauth_consumer_key: 'consumer-key', oauth_nonce: 'nonce-1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0', lis_person_name_full: 'Unverified Person' };
  const wrong = oauthSignature('POST', h.base + '/lti/launch', Object.entries(fields), 'not-the-secret');
  sent.push(wrong);
  const oauth = await refused(() => h.form('/lti/launch', { ...fields, oauth_signature: wrong }), 400, /Invalid OAuth signature/);
  assert.deepEqual([oauth.version, oauth.trace[0].parameters.oauth_consumer_key], ['1.1', 'consumer-key']);
  assert.ok(oauth.consumerId);
  assert.doesNotMatch(JSON.stringify(oauth), /Unverified Person/);
  await refused(() => h.form('/lti/launch', { ...fields, oauth_consumer_key: 'nobody' }), 400, /Unknown consumer/);

  const page = await (await fetch(`${h.base}/admin`, { headers: { Authorization: `Bearer ${secret}` } })).text();
  assert.match(page, /Refused launches/);
  assert.match(page, /Deployment mismatch/);
});

test('refused input is escaped, cut short and only readable by the administrator', async () => {
  assert.equal((await h.form('/lti/login', { iss: '<script>alert(1)</script>', login_hint: 'x'.repeat(5000) })).status, 400);
  assert.ok((await h.refusals()).at(-1).trace[0].parameters.login_hint.length < 1100);
  const page = await (await fetch(`${h.base}/admin`, { headers: { Authorization: `Bearer ${secret}` } })).text();
  assert.doesNotMatch(page, /<script>alert/);
  for (const path of ['/api/refused-launches', '/api/keyset-requests']) assert.equal((await fetch(h.base + path)).status, 401);
});

test('downloads of the tool keyset are recorded', async () => {
  await fetch(h.base + '/.well-known/jwks.json', { headers: { 'User-Agent': 'MoodleBot' } });
  const last = (await (await h.api('/api/keyset-requests')).json()).at(-1);
  assert.deepEqual([last.url, last.status, last.userAgent, last.direction], [h.base + '/.well-known/jwks.json', 200, 'MoodleBot', 'received']);
  assert.equal(last.headers['content-type'], 'application/json');
});

test('saved data holds no token, assertion, ID token, signature, secret or cookie', async () => {
  const id = await h.launch();
  for (const token of [undefined, 'echo', 'notice', 'type', 'refuse']) { mode.token = token; await h.lineitems(id); }
  mode = { token: 'echo' };
  await h.lineitems(id, { scope: SCOPE.score });
  assert.match((await h.tokenStep(id)).body, /\[redacted/);
  const saved = JSON.parse(h.state());
  const traces = JSON.stringify([saved.launches.map(l => l.trace), saved.refusals, saved.keysetRequests, saved.pending]);
  assert.ok(sent.length > 4);
  for (const value of [...sent, ACCESS_TOKEN, COOKIE, CONSUMER_SECRET, secret]) assert.ok(!traces.includes(value), `a trace holds ${value.slice(0, 30)}`);
  // The rest of the saved data: the consumer's own secret is stored to verify its signatures.
  const history = JSON.stringify([saved.launches, saved.refusals, saved.keysetRequests, saved.pending]);
  for (const value of [...sent, COOKIE, CONSUMER_SECRET, secret]) assert.ok(!history.includes(value), `saved history holds ${value.slice(0, 30)}`);
});

test('the trace stays clean when redaction of service responses is turned off', async () => {
  const raw = await start({ redactCredentials: false });
  try {
    const id = await raw.launch();
    mode.token = 'echo';
    await raw.lineitems(id);
    const trace = JSON.stringify((await raw.read(id)).trace);
    for (const value of [...sent, ACCESS_TOKEN, COOKIE]) assert.ok(!trace.includes(value));
  } finally { await raw.stop(); }
});

test('run exports leave the trace out, and clearing launches clears the new lists', async () => {
  await h.api('/api/run', { run: 'traced' }, 'PUT');
  await h.launch();
  const exported = await (await h.api('/api/runs/traced')).json();
  assert.equal(exported.launches[0].trace, undefined);
  assert.equal((await h.api('/api/launches', undefined, 'DELETE')).status, 200);
  assert.deepEqual([await h.refusals(), await (await h.api('/api/keyset-requests')).json()], [[], []]);
});

test('lists are capped and an older state file still loads', async () => {
  const one = await start();
  const { store } = one.harness;
  store.data.refusals = Array.from({ length: MAX_REFUSALS + 5 }, (_, i) => ({ id: String(i), trace: [] }));
  store.data.keysetRequests = Array.from({ length: MAX_KEYSET_REQUESTS + 5 }, () => ({}));
  store.save();
  assert.deepEqual([store.data.refusals.length, store.data.refusals[0].id, store.data.keysetRequests.length], [MAX_REFUSALS, '5', MAX_KEYSET_REQUESTS]);
  const trace = [{ type: 'login-request' }, ...Array.from({ length: MAX_TOKEN_ENTRIES + 3 }, (_, i) => ({ type: 'token-request', i }))];
  const trimmed = trimTrace(trace);
  assert.deepEqual([trimmed.length, trimmed[0].type, trimmed[1].i], [MAX_TOKEN_ENTRIES + 1, 'login-request', 3]);

  const id = await one.launch();
  const old = JSON.parse(one.state());
  delete old.refusals; delete old.keysetRequests;
  for (const l of old.launches) delete l.trace;
  await close(one.harness.server);
  writeFileSync(join(one.temp, 'state.json'), JSON.stringify(old));
  const again = createHarness({ baseUrl: one.base, token: secret, dataDir: one.temp });
  await new Promise(resolve => again.server.listen(Number(new URL(one.base).port), '127.0.0.1', resolve));
  try {
    assert.deepEqual(await one.refusals(), []);
    assert.equal((await fetch(`${one.base}/session/${id}`)).status, 200);
    assert.equal((await one.lineitems(id)).status, 200);
    assert.equal((await one.read(id)).trace.length, 1);
  } finally { await close(again.server); rmSync(one.temp, { recursive: true, force: true }); }
});
