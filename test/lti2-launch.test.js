import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { oauthSignature } from '../src/protocol.js';
import { parseSettings, settingsUrl, buildToolProxy } from '../src/lti2.js';

const admin = 'lti2-launch-test-admin';
const guid = 'tp-guid-launch';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { Connection: 'close', ...init.headers }, redirect: 'manual' });
let moodle, moodleBase, seen, stored, secretUsed;

function authFields(header) {
  const auth = new URLSearchParams();
  for (const pair of header.slice(6).split(', ')) { const [k, v] = pair.split('='); auth.set(decodeURIComponent(k), decodeURIComponent(v.slice(1, -1))); }
  return auth;
}
before(async () => {
  // A fake Moodle: profile, tool proxy and a Tool Settings service that checks the proxy signature.
  moodle = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    seen.push({ method: req.method, url: req.url, headers: req.headers, raw });
    if (req.url.startsWith('/profile')) {
      res.setHeader('Content-Type', 'application/vnd.ims.lti.v2.toolconsumerprofile+json');
      return res.end(JSON.stringify({ '@id': `${moodleBase}/profile`, service_offered: [{ '@id': 'tcp:ToolProxy.collection', endpoint: `${moodleBase}/toolproxy` }] }));
    }
    if (req.url === '/toolproxy') { const p = JSON.parse(raw); secretUsed = p.security_contract.shared_secret; res.writeHead(201, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ tool_proxy_guid: guid })); }
    if (req.url.startsWith('/settings/system')) {
      const auth = authFields(req.headers.authorization || 'OAuth ');
      if (auth.get('oauth_consumer_key') !== guid || auth.get('oauth_signature') !== oauthSignature(req.method, moodleBase + req.url, auth, secretUsed)) { res.writeHead(401); return res.end(); }
      if (raw) assert.equal(auth.get('oauth_body_hash'), createHash('sha1').update(raw).digest('base64'));
      if (req.method === 'PUT') { stored = JSON.parse(raw); res.writeHead(200); return res.end(); }
      res.setHeader('Content-Type', req.headers.accept); return res.end(JSON.stringify(stored ?? {}));
    }
    if (req.url.startsWith('/settings/tool')) { // LTI 1.3 style: bearer token, no tool proxy
      if (req.headers.authorization !== 'Bearer tool-token') { res.writeHead(401); return res.end(); }
      return res.end(JSON.stringify({ via: 'bearer' }));
    }
    res.writeHead(404); res.end();
  });
  moodleBase = await listen(moodle);
});
beforeEach(() => { seen = []; stored = undefined; });
after(async () => { await close(moodle); });

async function start() {
  const d = mkdtempSync(join(tmpdir(), 'lti2-launch-'));
  const probe = http.createServer(); const port = await new Promise(r => probe.listen(0, '127.0.0.1', () => r(probe.address().port))); await close(probe);
  const harness = createHarness({ baseUrl: `http://127.0.0.1:${port}`, token: admin, dataDir: d });
  await new Promise(r => harness.server.listen(port, '127.0.0.1', r));
  return { harness, url: `http://127.0.0.1:${port}`, stop: async () => { await close(harness.server); rmSync(d, { recursive: true, force: true }); } };
}
const api = (t, path, data, method = 'POST') => fetch(t.url + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin}` }, body: data ? JSON.stringify(data) : undefined });

// Register a tool proxy the way Moodle does, then return the harness registration.
async function registered(t, extra = {}) {
  const reg = await (await api(t, '/api/lti2/registrations', { name: 'Launch proxy', origins: [moodleBase], toolServices: ['tcp:ToolProxy.collection', 'tcp:ToolProxyBindingSettings'], ...extra })).json();
  const form = new URLSearchParams({ lti_message_type: 'ToolProxyRegistrationRequest', lti_version: 'LTI-2p0', reg_key: 'k', reg_password: 'p', tc_profile_url: `${moodleBase}/profile`, launch_presentation_return_url: `${moodleBase}/return` });
  const r = await fetch(`${t.url}/lti2/register/${reg.id}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  assert.match(r.headers.get('location'), /status=success/);
  return reg;
}
function launch(t, secret, extra = {}, key = guid) {
  const url = `${t.url}/lti/launch`;
  const p = new URLSearchParams({ lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-2p0', resource_link_id: 'rl-1', oauth_consumer_key: key, oauth_nonce: 'n-' + Math.random(), oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0', system_setting_url: `${moodleBase}/settings/system/${guid}`, ...extra });
  p.set('oauth_signature', oauthSignature('POST', url, p, secret));
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString() });
}
const secretOf = (t, id) => t.harness.store.data.lti2.find(r => r.id === id).sharedSecret;

test('a signed 2.0 launch with the proxy secret is accepted and recorded as version 2.0', async () => {
  const t = await start();
  try {
    const reg = await registered(t);
    const r = await launch(t, secretOf(t, reg.id));
    assert.equal(r.status, 303);
    const l = t.harness.store.data.launches.at(-1);
    assert.equal(l.version, '2.0'); assert.equal(l.registrationId, reg.id); assert.equal(l.claims.resource_link_id, 'rl-1');
    assert.equal(l.claims.oauth_signature, undefined);
    const page = await (await fetch(t.url + r.headers.get('location'))).text();
    assert.match(page, /Tool Settings/);
  } finally { await t.stop(); }
});

test('2.0 launches reject a wrong secret, an unknown guid, a replay and an unregistered proxy', async () => {
  const t = await start();
  try {
    const ready = await (await api(t, '/api/lti2/registrations', { name: 'Not registered', origins: [moodleBase] })).json();
    assert.equal((await launch(t, 'x', {}, ready.id)).status, 400); // never registered: no guid
    const reg = await registered(t);
    const secret = secretOf(t, reg.id);
    assert.equal((await launch(t, 'wrong-secret')).status, 400);
    assert.equal((await launch(t, secret, {}, 'unknown-guid')).status, 400);
    const sameNonce = { oauth_nonce: 'fixed-nonce' };
    assert.equal((await launch(t, secret, sameNonce)).status, 303);
    assert.equal((await launch(t, secret, sameNonce)).status, 400);
    assert.equal(t.harness.store.data.launches.length, 1);
  } finally { await t.stop(); }
});

test('Tool Settings: read and write a 2.0 proxy system setting signed with the shared secret', async () => {
  const t = await start();
  try {
    const reg = await registered(t);
    await launch(t, secretOf(t, reg.id));
    const id = t.harness.store.data.launches.at(-1).id;
    const put = await (await api(t, `/api/launches/${id}/actions`, { action: 'settings-put', level: 'system', settings: 'colour=blue\nsize=3' })).json();
    assert.equal(put.success, true); assert.deepEqual(stored, { colour: 'blue', size: '3' });
    const get = await (await api(t, `/api/launches/${id}/actions`, { action: 'settings-get', level: 'system' })).json();
    assert.deepEqual(get.response, { colour: 'blue', size: '3' });
    const full = await (await api(t, `/api/launches/${id}/actions`, { action: 'settings-put', level: 'system', format: 'full', settings: { a: 'b' } })).json();
    assert.equal(full.success, true); assert.equal(stored['@graph'][0]['@type'], 'ToolProxy'); assert.deepEqual(stored['@graph'][0].custom, { a: 'b' });
    assert.equal(seen.find(s => s.method === 'PUT').headers['content-type'], 'application/vnd.ims.lti.v2.toolsettings.simple+json');
  } finally { await t.stop(); }
});

test('Tool Settings refuses untrusted origins, missing URLs and bad settings', async () => {
  const t = await start();
  try {
    const reg = await registered(t);
    await launch(t, secretOf(t, reg.id), { system_setting_url: 'https://elsewhere.invalid/settings' });
    const id = t.harness.store.data.launches.at(-1).id;
    assert.equal((await api(t, `/api/launches/${id}/actions`, { action: 'settings-get', level: 'system' })).status, 400);
    assert.equal((await api(t, `/api/launches/${id}/actions`, { action: 'settings-get', level: 'link' })).status, 400); // no link_setting_url
    assert.equal((await api(t, `/api/launches/${id}/actions`, { action: 'settings-put', level: 'system', settingsUrl: `${moodleBase}/settings/system/x`, settings: { n: 5 } })).status, 400);
    assert.equal(seen.filter(s => s.url.startsWith('/settings')).length, 0);
  } finally { await t.stop(); }
});

test('a wrong proxy secret is reported by the platform as a 401 result', async () => {
  const t = await start();
  try {
    const reg = await registered(t);
    await launch(t, secretOf(t, reg.id));
    t.harness.store.data.lti2.find(r => r.id === reg.id).sharedSecret = 'changed-locally';
    const id = t.harness.store.data.launches.at(-1).id;
    const get = await (await api(t, `/api/launches/${id}/actions`, { action: 'settings-get', level: 'system' })).json();
    assert.equal(get.status, 401); assert.equal(get.success, false);
  } finally { await t.stop(); }
});

test('settings helpers', () => {
  assert.deepEqual(parseSettings('a=1\n b = two=2 '), { a: '1', b: 'two=2' });
  assert.deepEqual(parseSettings('{"a":"b"}'), { a: 'b' });
  assert.throws(() => parseSettings('{"a":1}'));
  assert.throws(() => parseSettings('no-equals'));
  assert.equal(settingsUrl({ system_setting_url: 'u1' }, 'system'), 'u1');
  assert.equal(settingsUrl({ 'https://purl.imsglobal.org/spec/lti/claim/custom': { context_setting_url: 'u2' } }, 'context'), 'u2');
  assert.equal(settingsUrl({}, 'link', 'u3'), 'u3');
  assert.equal(settingsUrl({ resource_link_id: '12', link_setting_url: 'https://m/links/{link_id}/custom' }, 'link'), 'https://m/links/12/custom');
  assert.equal(settingsUrl({ 'https://purl.imsglobal.org/spec/lti/claim/resource_link': { id: '7' }, 'https://purl.imsglobal.org/spec/lti/claim/custom': { link_setting_url: 'https://m/links/{link_id}/custom' } }, 'link'), 'https://m/links/7/custom');
  assert.throws(() => settingsUrl({ link_setting_url: 'https://m/links/{link_id}/custom' }, 'link'));
  assert.throws(() => settingsUrl({}, 'system'));
  assert.throws(() => settingsUrl({}, 'bogus', 'u'));
  const p = buildToolProxy({ base: 'https://t', name: 'X', profile: { '@id': 'https://m/p' }, tcProfileUrl: 'https://m/p', toolServices: ['tcp:ToolProxySettings', 'tcp:ToolProxy.collection'], sharedSecret: 's' });
  assert.deepEqual(p.security_contract.tool_service.map(s => s.action), [['GET', 'PUT'], ['POST']]);
  assert.deepEqual(p.tool_profile.resource_handler[0].message[0].parameter, [{ name: 'system_setting_url', variable: 'ToolProxy.custom.url' }]);
  const none = buildToolProxy({ base: 'https://t', name: 'X', profile: { '@id': 'https://m/p' }, tcProfileUrl: 'https://m/p', toolServices: ['tcp:ToolProxy.collection'], sharedSecret: 's' });
  assert.deepEqual(none.tool_profile.resource_handler[0].message[0].parameter, []);
});
