import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { TOOL_CONFIG, PLATFORM_CONFIG } from '../src/registration.js';
import { LTI, AGS, SCOPE, jwtSign, jwtParts, publicJwk, oauthSignature } from '../src/protocol.js';

const secret = 'registration-update-test-admin';
const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { Connection: 'close', ...init.headers }, redirect: 'manual' });
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
let h, fake, base, issuer, dir, platform, consumer, launchId, lti11Id, deployment = 'deployment-1', registrationStatus = 201;
const seen = [];
let outcomeSecret = 'first-secret';

const api = (path, data, headers = {}) => fetch(base + path, { method: data ? 'POST' : 'GET', headers: { Authorization: `Bearer ${secret}`, ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(data ? { body: JSON.stringify(data) } : {}) });
const form = (path, data) => fetch(base + path, { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(`admin:${secret}`).toString('base64'), Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) });
const stored = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));

async function lti13Launch() {
  const p = h.store.data.platforms[0];
  const login = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, client_id: p.clientId, login_hint: 'learner', target_link_uri: base + '/lti/launch' })}`);
  const auth = new URL(login.headers.get('location')); const t = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, aud: p.clientId, sub: 'learner', iat: t, exp: t + 60, nonce: auth.searchParams.get('nonce'), [LTI + 'deployment_id']: p.deploymentIds[0], [LTI + 'version']: '1.3.0', [LTI + 'message_type']: 'LtiResourceLinkRequest', [LTI + 'target_link_uri']: base + '/lti/launch', [LTI + 'resource_link']: { id: 'resource-1' }, [LTI + 'roles']: ['Learner'], [AGS + 'endpoint']: { scope: Object.values(SCOPE), lineitem: issuer + '/mod/lti/services.php/lineitem' } };
  const r = await fetch(base + '/lti/launch', { method: 'POST', body: new URLSearchParams({ state: auth.searchParams.get('state'), id_token: jwtSign(claims, privateKey, 'platform') }) });
  assert.equal(r.status, 303, await r.text());
  return { id: r.headers.get('location').split('/').pop(), authUrl: auth.origin + auth.pathname };
}
async function register(extra = {}) {
  const link = await (await api('/api/registration-links', { origins: [issuer], name: 'Renamed by registration', ...extra })).json();
  const u = new URL(link.url); u.searchParams.set('openid_configuration', issuer + '/discovery');
  assert.equal((await fetch(u)).status, 200);
  return fetch(link.url, { method: 'POST', headers: { Origin: base } });
}
const score = async () => (await api(`/api/launches/${launchId}/actions`, { action: 'score', scoreGiven: 50, scoreMaximum: 100 })).json();

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lti-update-test-'));
  fake = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    seen.push({ method: req.method, url: req.url, raw });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/discovery') return res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + '/ltix/auth', token_endpoint: issuer + '/ltix/token', jwks_uri: issuer + '/jwks', registration_endpoint: issuer + '/register', response_types_supported: ['id_token'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['private_key_jwt'], [PLATFORM_CONFIG]: { product_family_code: 'fixture' } }));
    if (req.url === '/register') {
      res.writeHead(registrationStatus);
      return res.end(JSON.stringify({ client_id: 'client-1', scope: SCOPE.score, [TOOL_CONFIG]: deployment ? { deployment_id: deployment } : {} }));
    }
    if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [publicJwk(privateKey, 'platform')] }));
    if (req.url.endsWith('/token')) return res.end(JSON.stringify({ access_token: 'service-token', token_type: 'Bearer', scope: new URLSearchParams(raw).get('scope') }));
    if (req.url === '/outcome') {
      const auth = new URLSearchParams();
      for (const pair of req.headers.authorization.slice(6).split(', ')) { const [k, v] = pair.split('='); auth.set(decodeURIComponent(k), decodeURIComponent(v.slice(1, -1))); }
      assert.equal(auth.get('oauth_body_hash'), createHash('sha1').update(raw).digest('base64'));
      const valid = auth.get('oauth_signature') === oauthSignature('POST', issuer + '/outcome', auth, outcomeSecret);
      res.writeHead(valid ? 200 : 401, { 'Content-Type': 'application/xml' });
      return res.end('<imsx_POXEnvelopeResponse/>');
    }
    res.writeHead(204); res.end();
  });
  issuer = await listen(fake);
  const reserve = http.createServer(); base = await listen(reserve); await close(reserve);
  h = createHarness({ baseUrl: base, token: secret, dataDir: dir });
  await new Promise(resolve => h.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  platform = await (await api('/api/platforms', { name: 'Before upgrade', issuer, clientId: 'client-1', deploymentIds: ['deployment-1'], authUrl: issuer + '/mod/lti/auth', tokenUrl: issuer + '/mod/lti/token', jwksUrl: issuer + '/jwks', serviceOrigins: ['https://services.example.invalid'] })).json();
  consumer = await (await api('/api/consumers', { name: 'Old consumer', key: 'key-1', secret: outcomeSecret, serviceOrigins: [issuer] })).json();
  launchId = (await lti13Launch()).id;
  const url = base + '/lti/launch';
  const params = new URLSearchParams({ lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', resource_link_id: 'link', user_id: 'learner', lis_result_sourcedid: 'source', lis_outcome_service_url: issuer + '/outcome', oauth_consumer_key: 'key-1', oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_nonce: 'nonce-1', oauth_version: '1.0' });
  params.set('oauth_signature', oauthSignature('POST', url, params, outcomeSecret));
  const r = await fetch(url, { method: 'POST', body: params });
  assert.equal(r.status, 303, await r.text()); lti11Id = r.headers.get('location').split('/').pop();
});
after(async () => { await close(h.server); await close(fake); rmSync(dir, { recursive: true, force: true }); });

test('editing a platform keeps its launches, stored URLs and keys, and uses the new endpoints', async () => {
  const before = stored();
  const r = await api(`/api/platforms/${platform.id}`, { issuer, clientId: 'client-1', name: 'After upgrade', authUrl: issuer + '/ltix/auth', tokenUrl: issuer + '/ltix/token' });
  assert.equal(r.status, 200);
  const p = await r.json();
  assert.equal(p.id, platform.id); assert.equal(p.name, 'After upgrade'); assert.equal(p.jwksUrl, platform.jwksUrl);
  assert.deepEqual(p.deploymentIds, ['deployment-1']); assert.deepEqual(p.origins, platform.origins);
  assert.equal(stored().privateKey, before.privateKey); assert.deepEqual(stored().launches, before.launches);
  seen.length = 0;
  assert.equal((await score()).success, true);
  assert.deepEqual(seen.map(s => s.url), ['/ltix/token', '/mod/lti/services.php/lineitem/scores']);
  assert.equal(jwtParts(new URLSearchParams(seen[0].raw).get('client_assertion')).claims.aud, issuer + '/ltix/token');
  assert.equal((await lti13Launch()).authUrl, issuer + '/ltix/auth');
  const restarted = createHarness({ baseUrl: base, token: secret, dataDir: dir });
  assert.equal(restarted.store.data.platforms[0].tokenUrl, issuer + '/ltix/token');
});

test('trusted origins and deployments are replaced when sent', async () => {
  const p = await (await api(`/api/platforms/${platform.id}`, { serviceOrigins: ['https://other.example.invalid'], deploymentIds: 'deployment-2, deployment-2' })).json();
  assert.deepEqual(p.origins, [issuer, 'https://other.example.invalid']); assert.deepEqual(p.deploymentIds, ['deployment-2']);
});

test('platform updates refuse identity changes, bad input and unauthorised callers, changing nothing', async () => {
  const before = stored().platforms;
  const path = `/api/platforms/${platform.id}`;
  for (const change of [{ issuer: issuer + '/other' }, { clientId: 'client-2' }, { id: 'x' }, { tokenURL: issuer }, { origins: [] }, { name: '' }, { authUrl: 'ftp://example.invalid' }, { jwksUrl: 'not a url' }, { serviceOrigins: ['file:///x'] }, { deploymentIds: [] }, { deploymentIds: [1] }]) {
    assert.equal((await api(path, { name: 'Changed', ...change })).status, 400, JSON.stringify(change));
  }
  assert.equal((await api('/api/platforms/unknown', { name: 'x' })).status, 404);
  assert.equal((await fetch(base + path, { method: 'POST', body: 'name=x' })).status, 401);
  assert.equal((await api(path, { name: 'x' }, { Origin: 'https://evil.invalid' })).status, 403);
  assert.deepEqual(stored().platforms, before);
});

test('the admin forms edit platforms and consumers', async () => {
  const page = await (await form('/admin/platforms/' + platform.id, { name: 'Form edit', authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks', deploymentIds: 'deployment-1', serviceOrigins: '' }));
  assert.equal(page.status, 303);
  assert.deepEqual(h.store.data.platforms[0].origins, [issuer]);
  assert.equal((await form('/admin/consumers/' + consumer.id, { name: 'Form consumer', secret: '', serviceOrigins: issuer })).status, 303);
  assert.equal(h.store.data.consumers[0].secret, 'first-secret');
  const html = await (await fetch(base + '/admin', { headers: { Authorization: `Bearer ${secret}` } })).text();
  assert.match(html, new RegExp(`action="/admin/platforms/${platform.id}"`)); assert.match(html, new RegExp(`action="/admin/consumers/${consumer.id}"`));
  assert.ok(!html.includes('first-secret'));
});

test('a consumer secret change applies to stored launches and the secret is never returned', async () => {
  const outcome = async () => (await api(`/api/launches/${lti11Id}/actions`, { action: 'outcome', scoreGiven: 50 })).json();
  assert.equal((await outcome()).status, 200);
  const r = await api(`/api/consumers/${consumer.id}`, { key: 'key-1', name: 'New name', secret: 'second-secret' });
  assert.equal(r.status, 200); const c = await r.json();
  assert.equal(c.secret, '[redacted]'); assert.equal(c.id, consumer.id); assert.deepEqual(c.origins, [issuer]);
  assert.equal((await outcome()).status, 401);
  outcomeSecret = 'second-secret';
  assert.equal((await outcome()).status, 200);
  const before = stored().consumers;
  for (const change of [{ key: 'key-2' }, { name: '' }, { secret: 5 }, { serviceOrigins: ['nope'] }, { id: 'x' }]) assert.equal((await api(`/api/consumers/${consumer.id}`, { name: 'x', ...change })).status, 400, JSON.stringify(change));
  assert.equal((await api('/api/consumers/unknown', { name: 'x' })).status, 404);
  assert.deepEqual(stored().consumers, before);
});

test('dynamic registration updates the platform with the same issuer and client', async () => {
  await api(`/api/platforms/${platform.id}`, { serviceOrigins: ['https://kept.example.invalid'] });
  deployment = 'deployment-9';
  const r = await register(); assert.equal(r.status, 200);
  assert.match(await r.text(), /Client client-1 updated/);
  const platforms = stored().platforms; assert.equal(platforms.length, 1);
  const [p] = platforms;
  assert.equal(p.id, platform.id); assert.equal(p.name, 'Renamed by registration');
  assert.equal(p.authUrl, issuer + '/ltix/auth'); assert.equal(p.tokenUrl, issuer + '/ltix/token');
  assert.deepEqual(p.deploymentIds, ['deployment-9']); assert.ok(p.origins.includes('https://kept.example.invalid'));
  assert.equal(p.dynamicRegistration.grantedScopes, SCOPE.score); assert.ok(p.updatedAt);
  seen.length = 0;
  assert.equal((await score()).success, true);
  assert.equal(seen.at(-1).url, '/mod/lti/services.php/lineitem/scores');
  deployment = undefined;
  assert.equal((await register()).status, 200);
  assert.deepEqual(stored().platforms[0].deploymentIds, ['deployment-9']);
  assert.equal(stored().platforms[0].dynamicRegistration.deploymentPending, false);
});

test('a failed dynamic update changes nothing', async () => {
  const before = stored().platforms;
  registrationStatus = 400; assert.equal((await register()).status, 502);
  registrationStatus = 201; deployment = 42; assert.equal((await register()).status, 502);
  assert.deepEqual(stored().platforms, before);
});

test('saved data from before this change still loads and can be edited', async () => {
  const old = stored(); for (const record of [...old.platforms, ...old.consumers]) delete record.updatedAt;
  const copy = mkdtempSync(join(tmpdir(), 'lti-update-old-'));
  writeFileSync(join(copy, 'state.json'), JSON.stringify(old));
  const other = createHarness({ baseUrl: base, token: secret, dataDir: copy });
  assert.equal(other.store.data.platforms[0].id, platform.id);
  rmSync(copy, { recursive: true, force: true });
});
