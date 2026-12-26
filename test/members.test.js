import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { LTI, NRPS, SCOPE, jwtSign, publicJwk, oauthSignature } from '../src/protocol.js';

const NRPS_TYPE = 'application/vnd.ims.lti-nrps.v2.membershipcontainer+json';
const LIS_TYPE = 'application/vnd.ims.lis.v2.membershipcontainer+json';
const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } });
const secret = 'automated-harness-test-token';
const keypair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKey = keypair.privateKey.export({ type: 'pkcs8', format: 'pem' });
let harness, platform, base, issuer, temp;
const seen = [];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const api = (path, data, method = 'POST') => fetch(base + path, { method, headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
const form = (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data), redirect: 'manual' });
const members = (id, input = {}) => api(`/api/launches/${id}/actions`, { action: 'members', ...input });

function oauthParams(header) {
  return new URLSearchParams(header.slice(6).split(', ').map(pair => { const [k, v] = pair.split('='); return [decodeURIComponent(k), decodeURIComponent(v.slice(1, -1))]; }));
}

async function launch13(changes = {}) {
  const r = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, login_hint: 'teacher', client_id: 'client-1', target_link_uri: base + '/lti/launch' })}`, { redirect: 'manual' });
  const u = new URL(r.headers.get('location'));
  const t = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, aud: 'client-1', sub: 'teacher', iat: t, exp: t + 300, nonce: u.searchParams.get('nonce'), [LTI + 'deployment_id']: 'deployment-1', [LTI + 'version']: '1.3.0', [LTI + 'message_type']: 'LtiResourceLinkRequest', [LTI + 'target_link_uri']: base + '/lti/launch', [LTI + 'roles']: [], [LTI + 'resource_link']: { id: '42' }, [LTI + 'custom']: { link_memberships_url: issuer + '/links/{link_id}/memberships' }, [NRPS + 'namesroleservice']: { context_memberships_url: issuer + '/members?type_id=3' }, ...changes };
  const done = await form('/lti/launch', { state: u.searchParams.get('state'), id_token: jwtSign(claims, privateKey, 'platform-key') });
  assert.equal(done.status, 303, await done.text());
  return done.headers.get('location').split('/').pop();
}
let nonce = 0;
async function launch11(changes = {}) {
  const input = { lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', resource_link_id: '42', user_id: 'teacher', oauth_consumer_key: 'legacy-key', oauth_nonce: `members-${++nonce}`, oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', custom_context_memberships_url: issuer + '/members-v1', custom_context_memberships_v2_url: issuer + '/members?type_id=3', custom_link_memberships_url: issuer + '/links/42/memberships', ...changes };
  input.oauth_signature = oauthSignature('POST', base + '/lti/launch', Object.entries(input), 'shared-secret');
  const done = await form('/lti/launch', input);
  assert.equal(done.status, 303, await done.text());
  return done.headers.get('location').split('/').pop();
}

before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'lti-harness-members-'));
  platform = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, issuer);
    seen.push({ method: req.method, url: req.url, accept: req.headers.accept, auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/jwks') return res.end(JSON.stringify({ keys: [publicJwk(privateKey, 'platform-key')] }));
    if (url.pathname === '/token') return res.end(JSON.stringify({ access_token: 'service-token', token_type: 'Bearer', scope: new URLSearchParams(raw).get('scope') }));
    if (req.headers.authorization?.startsWith('OAuth ')) {
      const auth = oauthParams(req.headers.authorization);
      if (auth.get('oauth_signature') !== oauthSignature(req.method, issuer + req.url, auth, 'shared-secret') || auth.get('oauth_body_hash') !== createHash('sha1').update(raw).digest('base64')) { res.writeHead(401); return res.end(JSON.stringify({ error: 'bad signature' })); }
    } else if (req.headers.authorization !== 'Bearer service-token') { res.writeHead(401); return res.end('{}'); }
    if (url.pathname === '/echo') { res.setHeader('Set-Cookie', 'session=abcdefgh12345678'); res.writeHead(500); return res.end(JSON.stringify({ page: `HTTP_AUTHORIZATION ${req.headers.authorization} ${decodeURIComponent(req.headers.authorization)}` })); }
    if (url.pathname === '/redirect') { res.writeHead(302, { Location: issuer + '/members' }); return res.end(); }
    // Like Moodle, the link endpoint offers only the LIS format.
    if (url.pathname.startsWith('/links/') && req.headers.accept !== LIS_TYPE) { res.writeHead(400); return res.end(JSON.stringify({ error: 'No handler found' })); }
    if (url.searchParams.get('rlid') === '999999') { res.writeHead(404); return res.end(JSON.stringify({ error: 'unknown resource link' })); }
    if (url.searchParams.get('limit')) res.setHeader('Link', `<${issuer}${url.pathname}?limit=1&from=1>; rel="next"`);
    return res.end(JSON.stringify({ members: [{ user_id: 'student' }] }));
  });
  issuer = await listen(platform);
  const reservation = http.createServer(); base = await listen(reservation); await close(reservation);
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  assert.equal((await api('/api/platforms', { name: 'Platform', issuer, clientId: 'client-1', deploymentIds: ['deployment-1'], authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks' })).status, 201);
  assert.equal((await api('/api/consumers', { name: 'Legacy', key: 'legacy-key', secret: 'shared-secret', serviceOrigins: [issuer] })).status, 201);
});
after(async () => { await close(harness.server); await close(platform); rmSync(temp, { recursive: true, force: true }); });

for (const [version, launch] of [['1.3', launch13], ['1.1', launch11]]) {
  test(`LTI ${version} reads context and link rosters in the default format`, async () => {
    const id = await launch();
    const context = await (await members(id)).json();
    assert.equal(context.success, true);
    assert.equal(context.request.url, issuer + '/members?type_id=3');
    assert.equal(context.request.accept, NRPS_TYPE);
    const link = await (await members(id, { source: 'link' })).json();
    assert.equal(link.success, true);
    assert.equal(link.request.url, issuer + '/links/42/memberships');
    assert.equal(link.request.accept, LIS_TYPE);
    assert.equal(seen.at(-1).accept, LIS_TYPE);
    assert.equal(seen.at(-1).auth.startsWith(version === '1.1' ? 'OAuth ' : 'Bearer '), true);
  });

  test(`LTI ${version} sends role, limit and rlid, then follows the next page`, async () => {
    const id = await launch();
    const result = await (await members(id, { role: 'Learner', limit: 1, rlid: '42' })).json();
    assert.equal(result.success, true);
    assert.equal(result.request.url, issuer + '/members?type_id=3&role=Learner&limit=1&rlid=42');
    const next = result.response.headers.link.match(/<([^>]+)>/)[1];
    const page = await (await members(id, { pageUrl: next })).json();
    assert.equal(page.success, true);
    assert.equal(page.request.url, next);
    const full = await (await members(id, { source: 'link', role: 'http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor' })).json();
    assert.equal(new URL(full.request.url).searchParams.get('role'), 'http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor');
    assert.equal(full.success, true);
  });

  test(`LTI ${version} reports platform refusals as they are`, async () => {
    const id = await launch();
    const wrongFormat = await (await members(id, { source: 'link', format: 'nrps' })).json();
    assert.equal(wrongFormat.success, false);
    assert.equal(wrongFormat.response.status, 400);
    assert.equal(wrongFormat.response.body.error, 'No handler found');
    const missing = await (await members(id, { rlid: '999999' })).json();
    assert.equal(missing.success, false);
    assert.equal(missing.response.status, 404);
    const redirected = await members(id, { membershipsUrl: issuer + '/redirect' });
    assert.equal(redirected.status, 502);
    assert.equal(seen.at(-1).url, '/redirect');
  });

  test(`LTI ${version} refuses bad options and untrusted URLs before calling the platform`, async () => {
    const id = await launch();
    const count = seen.length;
    for (const input of [{ source: 'course' }, { format: 'xml' }, { limit: '0' }, { limit: 'many' }, { role: ['Learner'] }, { rlid: 'x'.repeat(201) },
      { membershipsUrl: 'https://evil.invalid/members' }, { membershipsUrl: 'not a url' }, { pageUrl: 'https://evil.invalid/page' },
      { pageUrl: issuer + '/members', limit: '1' }]) {
      assert.equal((await members(id, input)).status, 400, JSON.stringify(input));
    }
    assert.equal(seen.length, count);
  });
}

test('an explicit memberships URL on a trusted origin is used', async () => {
  const id = await launch13();
  const result = await (await members(id, { membershipsUrl: issuer + '/other', format: 'lis' })).json();
  assert.equal(result.request.url, issuer + '/other');
  assert.equal(result.request.advertisedUrl, issuer + '/members?type_id=3');
  assert.equal(result.request.scope, SCOPE.members);
});

test('missing and unsubstituted link URLs are explained', async () => {
  for (const [custom, pattern] of [[{}, /link_memberships_url/], [{ link_memberships_url: '$LtiLink.memberships.url' }, /did not substitute/]]) {
    const id = await launch13({ [LTI + 'custom']: custom });
    const r = await members(id, { source: 'link' });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, pattern);
  }
});

test('LTI 1.1 falls back to the older context URL and refuses a launch with none', async () => {
  const older = await launch11({ custom_context_memberships_v2_url: '' });
  assert.equal((await (await members(older)).json()).request.url, issuer + '/members-v1');
  const none = await launch11({ custom_context_memberships_v2_url: '', custom_context_memberships_url: '' });
  assert.equal((await members(none)).status, 400);
});

test('a wrong consumer secret is reported and no secret or signature is saved', async () => {
  const id = await launch11();
  const consumer = harness.store.data.consumers[0];
  consumer.secret = 'not-the-secret';
  try {
    const result = await (await members(id)).json();
    assert.equal(result.success, false);
    assert.equal(result.response.status, 401);
  } finally { consumer.secret = 'shared-secret'; }
  const saved = JSON.stringify(harness.store.data.launches);
  assert.doesNotMatch(saved, /oauth_signature="|not-the-secret|service-token/);
});

test('the UI form reads a roster with blank options', async () => {
  for (const launch of [launch13, launch11]) {
    const id = await launch();
    const html = await (await fetch(`${base}/session/${id}`)).text();
    for (const name of ['source', 'format', 'role', 'limit', 'rlid', 'membershipsUrl', 'pageUrl']) assert.match(html, new RegExp(`name="${name}"`));
    const r = await form(`/session/${id}/actions`, { action: 'members', source: 'link', format: '', role: '', limit: '', rlid: '', membershipsUrl: '', pageUrl: '' });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /&quot;success&quot;: true/);
  }
});

test('credentials a platform repeats are redacted unless that is turned off', async () => {
  const echo = issuer + '/echo';
  for (const launch of [launch13, launch11]) {
    const id = await launch();
    const result = await (await members(id, { membershipsUrl: echo })).json();
    assert.equal(result.response.status, 500);
    assert.match(result.response.body.page, /\[redacted\]/);
    assert.equal(result.response.headers['set-cookie'], '[redacted]');
    const sent = seen.at(-1).auth;
    const value = sent.startsWith('Bearer ') ? sent.slice(7) : sent.match(/oauth_signature="([^"]*)"/)[1];
    for (const secretValue of [value, decodeURIComponent(value)]) assert.ok(!JSON.stringify(harness.store.data.launches).includes(secretValue));
  }
  const id = await launch13();
  await close(harness.server);
  const redacting = harness;
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp, redactCredentials: false });
  const listenAt = server => new Promise(resolve => server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  await listenAt(harness.server);
  try {
    const result = await (await members(id, { membershipsUrl: echo })).json();
    assert.match(result.response.body.page, /Bearer service-token/);
  } finally { await close(harness.server); harness = redacting; await listenAt(harness.server); }
});

test('a state file written before this change loads and reads a roster', async () => {
  const id = await launch13();
  const old = JSON.parse(readFileSync(join(temp, 'state.json'), 'utf8'));
  for (const key of ['lti2']) delete old[key];
  const dir = mkdtempSync(join(tmpdir(), 'lti-harness-old-'));
  writeFileSync(join(dir, 'state.json'), JSON.stringify(old));
  const restarted = createHarness({ baseUrl: base, token: secret, dataDir: dir });
  await close(harness.server);
  harness = restarted;
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  try { assert.equal((await (await members(id)).json()).success, true); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});
