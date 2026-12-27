import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { LTI, AGS, SCOPE, jwtSign, publicJwk } from '../src/protocol.js';

const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } });
const secret = 'automated-harness-test-token';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const allowed = [SCOPE.lineitem, SCOPE.readonly, SCOPE.score, SCOPE.result];
let harness, platform, base, issuer, temp, items;
const seen = [];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const collection = () => issuer + '/mod/lti/services.php/contexts/7/lineitems?type_id=3';
const itemURL = id => `${issuer}/mod/lti/services.php/contexts/7/lineitems/${id}/lineitem?type_id=3`;

// A synthetic AGS platform: tokens carry their scope, and line items are kept between calls.
async function serve(req, res) {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
  const u = new URL(req.url, issuer);
  seen.push({ method: req.method, path: u.pathname, query: u.search, raw, headers: req.headers });
  if (u.pathname === '/jwks') return send(200, { keys: [publicJwk(privateKey, 'platform-key')] });
  if (u.pathname === '/token') {
    const params = new URLSearchParams(raw);
    const granted = params.get('scope').split(' ').filter(s => allowed.includes(s));
    // The assertion is echoed to check that it is redacted before it is saved.
    if (!granted.length) return send(400, { error: 'invalid_scope', echo: params.get('client_assertion') });
    return send(200, { access_token: 'token:' + granted.join(' '), token_type: 'Bearer', scope: granted.join(' ') });
  }
  const scopes = (req.headers.authorization || '').replace('Bearer token:', '').split(' ');
  const has = (...names) => names.some(name => scopes.includes(name));
  const writes = req.method !== 'GET';
  const match = u.pathname.match(/\/lineitems(?:\/(\w+)\/lineitem)?(\/scores|\/results)?$/);
  if (!match) return send(404, { error: 'unknown' });
  if (match[2] === '/results') return has(SCOPE.result) ? send(200, []) : send(401, { reason: 'scope' });
  if (match[2]) {
    if (!has(SCOPE.score)) return send(401, { reason: 'scope' });
    if (JSON.parse(raw).userId === 'stranger') return send(400, { reason: 'User is not gradable' });
    return send(204);
  }
  if (!has(SCOPE.lineitem, ...(writes ? [] : [SCOPE.readonly]))) return send(401, { reason: 'scope' });
  if (!match[1]) {
    if (req.method === 'POST') { const id = itemURL(String(items.size + 20)); items.set(String(items.size + 20), { id, ...JSON.parse(raw) }); return send(201, { id, ...JSON.parse(raw) }); }
    const filter = [['resource_link_id', 'resourceLinkId'], ['resource_id', 'resourceId'], ['tag', 'tag']];
    let found = [...items.values()].filter(item => filter.every(([q, f]) => !u.searchParams.has(q) || item[f] === u.searchParams.get(q)));
    if (u.searchParams.has('limit')) { res.setHeader('Link', `<${collection()}&limit=1&from=1>; rel="next"`); found = found.slice(0, Number(u.searchParams.get('limit'))); }
    return send(200, found);
  }
  const item = items.get(match[1]);
  if (!item) return send(404, { reason: 'Grade item does not exist' });
  if (req.method === 'DELETE') { items.delete(match[1]); return send(204); }
  if (req.method === 'PUT') {
    const data = JSON.parse(raw);
    if (!data.label || !data.scoreMaximum) return send(400, { reason: 'No label or Score Maximum' });
    items.set(match[1], { ...data, id: item.id });
    return send(200, { ...data, echoed: true }); // Like Moodle, echo the request.
  }
  return send(200, item);
}

async function api(path, data, method = 'POST') {
  return fetch(base + path, { method, headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
}
async function form(path, data) {
  return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data), redirect: 'manual' });
}
async function launch({ messageType = 'LtiResourceLinkRequest', scope = allowed, claims = {} } = {}) {
  const r = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, login_hint: 'user-1', client_id: 'client-1' })}`, { redirect: 'manual' });
  const u = new URL(r.headers.get('location'));
  const t = Math.floor(Date.now() / 1000);
  const all = { iss: issuer, aud: 'client-1', sub: 'user-1', iat: t, exp: t + 300, nonce: u.searchParams.get('nonce') || randomUUID(), [LTI + 'deployment_id']: 'd1', [LTI + 'version']: '1.3.0', [LTI + 'message_type']: messageType, [LTI + 'target_link_uri']: base + '/lti/launch', [LTI + 'roles']: [], [LTI + 'resource_link']: { id: 'link-1' }, [AGS + 'endpoint']: { scope, lineitems: collection(), lineitem: itemURL('9') }, ...claims };
  const done = await form('/lti/launch', { state: u.searchParams.get('state'), id_token: jwtSign(all, privateKey, 'platform-key') });
  assert.equal(done.status, 303);
  return done.headers.get('location').split('/').pop();
}
const run = (id, data) => api(`/api/launches/${id}/actions`, data);
const act = async (id, data) => { const r = await run(id, data); const body = await r.json(); assert.equal(r.status, 200, body.error); return body; };
const calls = () => seen.filter(s => s.path.includes('/lineitems')).map(s => s.method);

before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'lti-harness-ags-'));
  platform = http.createServer(serve); issuer = await listen(platform);
  const reservation = http.createServer(); base = await listen(reservation); await close(reservation);
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  const r = await api('/api/platforms', { name: 'AGS platform', issuer, clientId: 'client-1', deploymentIds: ['d1'], authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks' });
  assert.equal(r.status, 201);
});
beforeEach(() => {
  seen.length = 0;
  items = new Map([['9', { id: itemURL('9'), label: 'Activity', scoreMaximum: 100, resourceId: 'r1', tag: 't1', resourceLinkId: 'link-1', submissionReview: { url: 'https://tool.example/review' }, 'https://vendor.example/extra': { keep: true } }]]);
});
after(async () => { await close(harness.server); await close(platform); rmSync(temp, { recursive: true, force: true }); });

test('reads one line item from the advertised URL with the read-only scope', async () => {
  const result = await act(await launch(), { action: 'lineitem' });
  assert.equal(result.success, true);
  assert.equal(result.request.url, itemURL('9'));
  assert.equal(result.request.scope, SCOPE.readonly);
  assert.equal(result.response.body.label, 'Activity');
  assert.equal(seen.at(-1).headers.accept, 'application/vnd.ims.lis.v2.lineitem+json');
});

test('update changes only the supplied fields and reads the item back', async () => {
  const id = await launch();
  const original = items.get('9');
  const result = await act(id, { action: 'update-lineitem', label: 'Renamed', scoreMaximum: '50' });
  assert.deepEqual(calls(), ['GET', 'PUT', 'GET']);
  const put = seen.find(s => s.method === 'PUT' && s.path !== '/token');
  assert.equal(put.headers['content-type'], 'application/vnd.ims.lis.v2.lineitem+json');
  assert.deepEqual(JSON.parse(put.raw), { ...original, label: 'Renamed', scoreMaximum: 50 });
  assert.equal(result.success, true);
  assert.equal(result.before.response.body.label, 'Activity');
  assert.equal(result.request.body.label, 'Renamed');
  assert.equal(result.response.body.echoed, true);
  assert.equal(result.after.response.body.label, 'Renamed');
  assert.equal(result.after.response.body.echoed, undefined);
});

test('update refuses fixed or invalid fields before calling the platform', async () => {
  const id = await launch();
  for (const bad of [{ id: 'x' }, { resourceLinkId: 'x' }, { label: '' }, { label: 5 }, { scoreMaximum: 0 }, { scoreMaximum: 'ten' }, { tag: null }, { resourceId: 3 }, { omitFields: ['id'] }, { omitFields: 'resourceLinkId' }, { omitFields: 7 }, { tag: 'a', omitFields: ['tag'] }]) {
    assert.equal((await run(id, { action: 'update-lineitem', ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(calls(), []);
});

test('omitted fields are sent incomplete and reported as an observation', async () => {
  const result = await act(await launch(), { action: 'update-lineitem', omitFields: 'tag, submissionReview, nothing' });
  assert.equal('success' in result, false);
  assert.equal('tag' in result.request.body, false);
  assert.equal(result.request.body.resourceId, 'r1');
  assert.deepEqual(result.observation.omitted, ['tag', 'submissionReview', 'nothing']);
  assert.deepEqual(result.observation.fields.tag, { before: 't1', after: '(absent)' });
  assert.equal(result.response.status, 200);
  const refused = await act(await launch(), { action: 'update-lineitem', omitFields: ['label'] });
  assert.equal(refused.response.status, 400);
  assert.equal(refused.after.response.body.label, 'Activity');
});

test('update stops when the item cannot be read', async () => {
  const result = await act(await launch(), { action: 'update-lineitem', label: 'x', lineitemUrl: itemURL('404') });
  assert.equal(result.stage, 'before');
  assert.equal(result.success, false);
  assert.equal(result.before.response.status, 404);
  assert.deepEqual(calls(), ['GET']);
});

test('delete removes the item and the next read reports the platform 404', async () => {
  const id = await launch();
  const result = await act(id, { action: 'delete-lineitem' });
  assert.equal(result.request.method, 'DELETE');
  assert.equal(result.response.status, 204);
  assert.equal(result.success, true);
  const gone = await act(id, { action: 'lineitem' });
  assert.equal(gone.success, false);
  assert.equal(gone.response.status, 404);
});

test('list filters are added to the advertised URL', async () => {
  items = new Map([['1', { id: itemURL('1'), resourceId: 'a', tag: 'shared' }], ['2', { id: itemURL('2'), resourceId: 'b', tag: 'shared', resourceLinkId: 'link-1' }], ['3', { id: itemURL('3') }]]);
  const id = await launch();
  const list = async filters => (await act(id, { action: 'lineitems', ...filters })).response.body.map(item => item.id);
  assert.deepEqual(await list({ tag: 'shared' }), [itemURL('1'), itemURL('2')]);
  assert.deepEqual(await list({ resourceId: 'b' }), [itemURL('2')]);
  assert.deepEqual(await list({ resourceId: 'a', tag: 'shared' }), [itemURL('1')]);
  assert.deepEqual(await list({ resourceLinkId: 'link-1' }), [itemURL('2')]);
  assert.deepEqual(await list({ tag: 'no such tag' }), []);
  assert.equal(seen.at(-1).query, '?type_id=3&tag=no+such+tag');
  const paged = await act(id, { action: 'lineitems', limit: 1, tag: '' });
  assert.match(paged.response.headers.link, /rel="next"/);
  assert.equal(paged.request.url, collection() + '&limit=1');
  const next = await act(id, { action: 'lineitems', pageUrl: collection() + '&limit=1&from=1' });
  assert.equal(next.request.url, collection() + '&limit=1&from=1');
});

test('list refuses bad filters', async () => {
  const id = await launch();
  for (const bad of [{ limit: 0 }, { limit: 'all' }, { tag: {} }, { tag: 'a', pageUrl: collection() }]) {
    assert.equal((await run(id, { action: 'lineitems', ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(calls(), []);
});

test('create keeps its defaults, takes new ids and leaves empty ones out', async () => {
  const id = await launch();
  const body = async extra => (await act(id, { action: 'create-lineitem', ...extra })).request.body;
  const defaults = await body({});
  assert.equal(defaults.resourceId, 'harness-quiz'); assert.equal(defaults.tag, 'harness');
  const custom = await body({ resourceId: 'mine', tag: 'other' });
  assert.equal(custom.resourceId, 'mine'); assert.equal(custom.tag, 'other');
  const bare = await body({ resourceId: '', tag: '' });
  assert.equal('resourceId' in bare, false); assert.equal('tag' in bare, false);
  assert.equal((await run(id, { action: 'create-lineitem', tag: 4 })).status, 400);
});

test('a score can be sent for a named user, the default stays the launching user', async () => {
  const id = await launch();
  assert.equal((await act(id, { action: 'score', scoreGiven: 1 })).request.body.userId, 'user-1');
  assert.equal((await act(id, { action: 'score', scoreGiven: 1, userId: '' })).request.body.userId, 'user-1');
  assert.equal((await act(id, { action: 'score', scoreGiven: 1, userId: '42' })).request.body.userId, '42');
  const stranger = await act(id, { action: 'score', scoreGiven: 1, userId: 'stranger' });
  assert.equal(stranger.success, false); assert.equal(stranger.response.status, 400);
  assert.equal((await run(id, { action: 'score', scoreGiven: 1, userId: 42 })).status, 400);
});

test('a refused scope override is the platform result, not a harness error', async () => {
  const id = await launch();
  for (const action of ['lineitems', 'lineitem', 'delete-lineitem', 'create-lineitem', 'score', 'results']) {
    const result = await act(id, { action, scoreGiven: 1, scope: action === 'score' ? SCOPE.result : SCOPE.score });
    if (action === 'score') assert.equal(result.request.scope, SCOPE.result);
    assert.equal(result.success, false, action);
    assert.equal(result.response.status, 401, action);
  }
  assert.ok(items.has('9'), 'nothing was deleted');
  const update = await act(id, { action: 'update-lineitem', label: 'no', scope: SCOPE.readonly });
  assert.equal(update.response.status, 401);
  assert.equal(update.before.response.status, 200);
  assert.equal(update.after.response.body.label, 'Activity');
  const token = await act(id, { action: 'lineitem', scope: 'https://example.test/unknown' });
  assert.equal(token.success, false);
  assert.equal(token.response.stage, 'token');
  assert.equal(token.response.status, 400);
  assert.equal(token.response.body.error, 'invalid_scope');
  assert.equal(token.response.body.echo, '[redacted]');
  const saved = JSON.stringify(harness.store.data.launches);
  assert.equal(saved.includes('token:'), false);
});

test('an override skips the advertised scope check, without it the harness still refuses', async () => {
  const id = await launch({ scope: [SCOPE.readonly] });
  assert.equal((await run(id, { action: 'delete-lineitem' })).status, 403);
  assert.equal((await run(id, { action: 'update-lineitem', label: 'x' })).status, 403);
  const result = await act(id, { action: 'delete-lineitem', scope: SCOPE.readonly });
  assert.equal(result.response.status, 401);
});

test('line item URLs on other origins are refused', async () => {
  const id = await launch();
  for (const action of ['lineitem', 'update-lineitem', 'delete-lineitem']) {
    assert.equal((await run(id, { action, lineitemUrl: 'http://elsewhere.invalid/lineitem', scope: SCOPE.lineitem })).status, 400);
  }
  assert.equal(seen.filter(s => s.path === '/token').length, 0);
});

test('submission review can read one item but not change it', async () => {
  const id = await launch({ messageType: 'LtiSubmissionReviewRequest', claims: { [LTI + 'for_user']: { user_id: 'learner' } } });
  assert.equal((await act(id, { action: 'lineitem' })).success, true);
  for (const action of ['update-lineitem', 'delete-lineitem', 'create-lineitem', 'score']) {
    assert.equal((await run(id, { action, scoreGiven: 1, userId: 'learner', scope: SCOPE.lineitem })).status, 403, action);
  }
  assert.deepEqual(calls(), ['GET']);
});

test('every new action has a form, and blank update fields keep their values', async () => {
  const id = await launch();
  const page = await (await fetch(`${base}/session/${id}`)).text();
  for (const action of ['lineitem', 'update-lineitem', 'delete-lineitem', 'lineitems']) assert.ok(page.includes(`value="${action}"`), action);
  for (const name of ['userId', 'scope', 'omitFields', 'resourceLinkId', 'limit']) assert.ok(page.includes(`name="${name}"`), name);
  const submit = data => form(`/session/${id}/actions`, data);
  const blank = { lineitemUrl: itemURL('9'), label: 'From form', scoreMaximum: '', resourceId: '', tag: '', omitFields: '', scope: '' };
  assert.equal((await submit({ action: 'update-lineitem', ...blank })).status, 200);
  assert.equal(items.get('9').tag, 't1'); assert.equal(items.get('9').label, 'From form');
  assert.equal((await submit({ action: 'lineitems', resourceLinkId: '', resourceId: '', tag: 't1', limit: '', pageUrl: '', scope: '' })).status, 200);
  assert.equal((await submit({ action: 'lineitem', lineitemUrl: '', scope: '' })).status, 200);
  assert.equal((await submit({ action: 'delete-lineitem', lineitemUrl: itemURL('9'), scope: '' })).status, 200);
  assert.equal(items.has('9'), false);
});
