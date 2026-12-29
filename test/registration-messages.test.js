// Choosing messages and placements in dynamic registration, and comparing what the platform answers.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness } from '../src/server.js';
import { TOOL_CONFIG, PLATFORM_CONFIG, clientMetadata, compareRegistration } from '../src/registration.js';
import { SCOPE } from '../src/protocol.js';

const secret = 'registration-messages-test-admin';
const registrationToken = 'short-lived-platform-token';
const accessToken = 'registration-access-token-value';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { Connection: 'close', ...init.headers }, redirect: 'manual' });
let h, platform, base, issuer, dir, mode, sent, client = 0;

// Answers like a platform that keeps only the type and URL of the last deep linking message.
function respond(metadata) {
  const config = metadata[TOOL_CONFIG];
  const last = config.messages.filter(m => m.type === 'LtiDeepLinkingRequest').at(-1);
  let messages = last ? [{ type: last.type, target_link_uri: last.target_link_uri ?? '' }] : undefined;
  if (mode === 'echo') messages = config.messages;
  const response = {
    ...metadata, client_id: mode === 'same-client' ? 'same-client' : `client-${++client}`, scope: SCOPE.score,
    registration_access_token: accessToken, client_secret: 'client-secret-value',
    registration_client_uri: `${issuer}/register?access_token=${accessToken}`, echoed: `Bearer ${registrationToken}`,
    [TOOL_CONFIG]: { deployment_id: '1', ...(messages ? { messages } : {}) },
  };
  return response;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lti-messages-test-'));
  platform = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/discovery') return res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks', registration_endpoint: issuer + '/register', response_types_supported: ['id_token'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['private_key_jwt'], [PLATFORM_CONFIG]: { product_family_code: 'fixture' } }));
    sent = JSON.parse(raw);
    if (mode === 'refuse') { res.writeHead(400); return res.end(JSON.stringify({ error: 'unknown placement', token: registrationToken, registration_access_token: accessToken })); }
    res.writeHead(201); res.end(JSON.stringify(respond(sent)));
  });
  issuer = await listen(platform);
  const reserve = http.createServer(); base = await listen(reserve); await close(reserve);
  await start();
});
async function start(options = {}) {
  h = createHarness({ baseUrl: base, token: secret, dataDir: dir, ...options });
  await new Promise(resolve => h.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
}
beforeEach(async () => { mode = ''; sent = undefined; await api('PUT', '/api/launch-paths', { names: ['select', 'nav'], contentSelection: null }); });
after(async () => { await close(h.server); await close(platform); rmSync(dir, { recursive: true, force: true }); });

const api = (method, path, data) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` }, ...(data ? { body: JSON.stringify(data) } : {}) });
const issue = data => api('POST', '/api/registration-links', { origins: [issuer], name: 'Messages tool', ...data });
async function complete(url) {
  const u = new URL(url); u.searchParams.set('openid_configuration', issuer + '/discovery'); u.searchParams.set('registration_token', registrationToken);
  const confirm = await fetch(u);
  if (confirm.status !== 200) return confirm;
  return fetch(url, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
}
// Registers with the given messages and returns the saved platform.
async function register(messages) {
  const link = await issue(messages === undefined ? {} : { messages });
  assert.equal(link.status, 201);
  const done = await complete((await link.json()).url);
  assert.equal(done.status, 200);
  return (await (await api('GET', '/api/platforms')).json()).at(-1);
}

test('the default registration is unchanged', async () => {
  const expected = [
    { type: 'LtiDeepLinkingRequest', target_link_uri: `${base}/lti/launch`, label: 'Select harness content', placements: ['ContentArea'], supported_types: ['ltiResourceLink'] },
    { type: 'LtiSubmissionReviewRequest', target_link_uri: `${base}/lti/launch`, label: 'Review harness submission' },
  ];
  const saved = await register();
  assert.deepEqual(sent[TOOL_CONFIG].messages, expected);
  assert.deepEqual(sent, clientMetadata(base, 'Messages tool', { names: ['select', 'nav'], contentSelection: null }));
  assert.deepEqual(saved.dynamicRegistration.request, sent);
});

test('one, several, unknown and no placements are sent as chosen', async () => {
  const one = await register([{ type: 'LtiDeepLinkingRequest', placements: ['RichTextEditor'] }]);
  assert.deepEqual(sent[TOOL_CONFIG].messages, [{ type: 'LtiDeepLinkingRequest', placements: ['RichTextEditor'], supported_types: ['ltiResourceLink'] }]);
  assert.deepEqual(one.dynamicRegistration.comparison.messages[0].requestedPlacements, ['RichTextEditor']);

  await register([{ type: 'LtiDeepLinkingRequest', placements: 'ContentArea, RichTextEditor' }]);
  assert.deepEqual(sent[TOOL_CONFIG].messages[0].placements, ['ContentArea', 'RichTextEditor']);

  await register([{ type: 'https://vendor.example/message/Report', placements: ['https://vendor.example/placement/gradebook', 'NoSuchPlacement'] }]);
  assert.deepEqual(sent[TOOL_CONFIG].messages, [{ type: 'https://vendor.example/message/Report', placements: ['https://vendor.example/placement/gradebook', 'NoSuchPlacement'] }]);

  await register([{ type: 'LtiResourceLinkRequest' }, { type: 'LtiResourceLinkRequest', placements: [] }]);
  assert.deepEqual(sent[TOOL_CONFIG].messages, [{ type: 'LtiResourceLinkRequest' }, { type: 'LtiResourceLinkRequest', placements: [] }]);

  const none = await register([]);
  assert.deepEqual(sent[TOOL_CONFIG].messages, []);
  assert.deepEqual(none.dynamicRegistration.comparison.messages, []);
});

test('each message has its own label, target URL, icon and custom parameters', async () => {
  await register([
    { type: 'LtiDeepLinkingRequest', label: 'Pick', url: `${base}/lti/launch/select`, icon: 'https://icons.example/pick.png', custom: { area: 'one' } },
    { type: 'LtiResourceLinkRequest', label: 'Navigate', url: `${base}/lti/launch/nav?from=menu`, icon: 'https://icons.example/nav.png', custom: 'area=two\r\nuser=$User.id' },
  ]);
  assert.deepEqual(sent[TOOL_CONFIG].messages, [
    { type: 'LtiDeepLinkingRequest', target_link_uri: `${base}/lti/launch/select`, label: 'Pick', icon_uri: 'https://icons.example/pick.png', custom_parameters: { area: 'one' }, supported_types: ['ltiResourceLink'] },
    { type: 'LtiResourceLinkRequest', target_link_uri: `${base}/lti/launch/nav?from=menu`, label: 'Navigate', icon_uri: 'https://icons.example/nav.png', custom_parameters: { area: 'two', user: '$User.id' } },
  ]);
});

test('requested and granted are compared without assuming anything was granted', async () => {
  const saved = await register([
    { type: 'LtiDeepLinkingRequest', placements: ['ContentArea'], url: `${base}/lti/launch/select` },
    { type: 'LtiDeepLinkingRequest', placements: ['RichTextEditor'], url: `${base}/lti/launch/nav` },
    { type: 'LtiSubmissionReviewRequest' },
  ]);
  const { messages, grantedScopes, requestedScopes } = saved.dynamicRegistration.comparison;
  // The platform answered for the second deep linking message only.
  assert.deepEqual(messages.map(m => [m.returned, m.returnedUrl, m.grantedPlacements]), [[false, null, null], [true, `${base}/lti/launch/nav`, null], [false, null, null]]);
  assert.deepEqual(grantedScopes, [SCOPE.score]);
  assert.equal(requestedScopes.length, Object.keys(SCOPE).length);

  mode = 'echo';
  const echoed = await register([{ type: 'LtiDeepLinkingRequest', placements: ['ContentArea', 'RichTextEditor'] }]);
  assert.deepEqual(echoed.dynamicRegistration.comparison.messages[0].grantedPlacements, ['ContentArea', 'RichTextEditor']);

  const changed = compareRegistration(
    { scope: '', [TOOL_CONFIG]: { messages: [{ type: 'LtiDeepLinkingRequest', target_link_uri: 'https://a.example/1' }] } },
    { [TOOL_CONFIG]: { messages: [null, { type: 'LtiDeepLinkingRequest', target_link_uri: 'https://a.example/2' }, { type: 'Extra' }] } });
  assert.equal(changed.messages[0].returnedUrl, 'https://a.example/2');
  assert.deepEqual(changed.unrequested, [{ type: 'Extra' }]);
  assert.equal(changed.grantedScopes, null);
});

test('the full response is saved without tokens or secrets, also with redaction off', async () => {
  for (const redactCredentials of [true, false]) {
    await close(h.server); await start({ redactCredentials });
    const saved = await register();
    const { response } = saved.dynamicRegistration;
    assert.equal(response.registration_access_token, '[redacted]');
    assert.equal(response.client_secret, '[redacted]');
    assert.equal(response.registration_client_uri, `${issuer}/register?access_token=[redacted]`);
    assert.equal(response.echoed, 'Bearer [redacted]');
    assert.equal(response.redirect_uris.length, 3);
    const state = readFileSync(join(dir, 'state.json'), 'utf8');
    for (const value of [accessToken, registrationToken, 'client-secret-value']) assert.ok(!state.includes(value), value);
  }
  await close(h.server); await start();
});

test('a refusal shows the platform status and body without tokens', async () => {
  for (const redactCredentials of [true, false]) {
    await close(h.server); await start({ redactCredentials });
    mode = 'refuse';
    const before = (await (await api('GET', '/api/platforms')).json()).length;
    const link = await (await issue({ messages: [{ type: 'LtiResourceLinkRequest', placements: ['Unknown'] }] })).json();
    const done = await complete(link.url);
    assert.equal(done.status, 502);
    const page = await done.text();
    assert.match(page, /upstream HTTP 400: .*unknown placement/);
    assert.ok(!page.includes(accessToken) && !page.includes(registrationToken));
    assert.equal((await (await api('GET', '/api/platforms')).json()).length, before);
  }
  await close(h.server); await start();
});

test('bad messages are refused when the link is made', async () => {
  const good = { type: 'LtiDeepLinkingRequest' };
  const bad = [
    'LtiDeepLinkingRequest', {}, [null], [{}], [{ type: '' }], [{ type: 'two words' }], [{ type: 5 }],
    [{ ...good, extra: 1 }], [{ ...good, url: 'https://elsewhere.example/lti/launch' }], [{ ...good, url: `${base}/lti/launch/missing` }], [{ ...good, url: '' }],
    [{ ...good, icon: 'javascript:alert(1)' }], [{ ...good, icon: 'not a url' }], [{ ...good, label: '' }], [{ ...good, label: 'x'.repeat(256) }],
    [{ ...good, custom: 'no-equals' }], [{ ...good, custom: { a: 1 } }], [{ ...good, placements: 5 }], [{ ...good, placements: [''] }],
    [{ ...good, placements: Array(21).fill('a') }], Array(11).fill(good),
  ];
  for (const messages of bad) assert.equal((await issue({ messages })).status, 400, JSON.stringify(messages).slice(0, 100));
  assert.equal((await issue({ messages: null })).status, 400);
});

test('a launch URL removed after the link was made is refused before anything is sent', async () => {
  const link = await (await issue({ messages: [{ type: 'LtiDeepLinkingRequest', url: `${base}/lti/launch/select` }] })).json();
  await api('PUT', '/api/launch-paths', { names: [] });
  assert.equal((await complete(link.url)).status, 400);
  assert.equal(sent, undefined);
});

test('updating a registration replaces the saved request and response', async () => {
  mode = 'same-client';
  const first = await register();
  const second = await register([{ type: 'LtiResourceLinkRequest', placements: ['ContentArea'] }]);
  assert.equal(second.id, first.id);
  assert.deepEqual(second.dynamicRegistration.request[TOOL_CONFIG].messages, [{ type: 'LtiResourceLinkRequest', placements: ['ContentArea'] }]);
  assert.equal(second.dynamicRegistration.comparison.messages.length, 1);
});

test('the admin forms choose messages and show what was requested and granted', async () => {
  const basic = `Basic ${Buffer.from(`admin:${secret}`).toString('base64')}`;
  const post = fields => fetch(base + '/admin/registration-links', { method: 'POST', headers: { Authorization: basic, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ origins: issuer, name: 'Form tool', ...fields }).toString() });
  const link = async response => (await response.text()).match(/<code>([^<]+)<\/code>/)[1];
  // As a browser sends it, with every row blank.
  const blank = Object.fromEntries([1, 2, 3, 4].flatMap(n => ['type', 'placements', 'label', 'url', 'icon', 'custom'].map(key => [`message${n}_${key}`, ''])));

  assert.equal((await complete(await link(await post({ ...blank, messageChoice: 'default' })))).status, 200);
  assert.equal(sent[TOOL_CONFIG].messages.length, 2);

  assert.equal((await complete(await link(await post({ ...blank, messageChoice: 'chosen' })))).status, 200);
  assert.deepEqual(sent[TOOL_CONFIG].messages, []);

  const chosen = { ...blank, messageChoice: 'chosen', message2_type: ' LtiDeepLinkingRequest ', message2_placements: 'ContentArea, Custom<Place>', message2_label: 'Pick', message2_url: `${base}/lti/launch/select`, message2_icon: 'https://icons.example/a.png', message2_custom: 'a=1\r\nb=2' };
  const done = await (await complete(await link(await post(chosen)))).text();
  assert.deepEqual(sent[TOOL_CONFIG].messages, [{ type: 'LtiDeepLinkingRequest', target_link_uri: `${base}/lti/launch/select`, label: 'Pick', icon_uri: 'https://icons.example/a.png', custom_parameters: { a: '1', b: '2' }, placements: ['ContentArea', 'Custom<Place>'], supported_types: ['ltiResourceLink'] }]);
  const admin = await (await fetch(base + '/admin', { headers: { Authorization: basic } })).text();
  for (const text of [done, admin]) {
    assert.match(text, /Requested and granted/);
    assert.match(text, /ContentArea, Custom&lt;Place&gt;<\/td><td>returned<\/td><td>not stated/);
    assert.ok(!text.includes('Custom<Place>') && !text.includes(accessToken));
  }
  assert.match(admin, /name="message4_custom"/);

  assert.equal((await post({ ...blank, messageChoice: 'default', message1_type: 'LtiDeepLinkingRequest' })).status, 400);
  assert.equal((await post({ ...blank, messageChoice: 'chosen', message1_label: 'No type' })).status, 400);
  assert.equal((await post({ messageChoice: 'other' })).status, 400);
});

test('a platform saved before this change still loads and is shown as not recorded', async () => {
  await close(h.server);
  const file = join(dir, 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.platforms = [{ ...state.platforms[0], name: 'Old record', dynamicRegistration: { grantedScopes: SCOPE.score, deploymentPending: false } }];
  writeFileSync(file, JSON.stringify(state));
  await start();
  const basic = `Basic ${Buffer.from(`admin:${secret}`).toString('base64')}`;
  const admin = await fetch(base + '/admin', { headers: { Authorization: basic } });
  assert.equal(admin.status, 200);
  assert.match(await admin.text(), /Requested and granted: Old record[^]*Not recorded/);
});
