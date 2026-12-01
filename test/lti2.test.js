import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { buildToolProxy, serviceEndpoint, parseToolServices, redactRegistration } from '../src/lti2.js';
import { oauthSignature, oauthHeader } from '../src/protocol.js';

const admin = 'lti2-registration-test-admin';
const regKey = 'tp-guid-1'; const regPassword = 'tp-secret-1';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { Connection: 'close', ...init.headers }, redirect: 'manual' });
let h, moodle, moodleBase, base, dir, mode, seen;

function profile() {
  const id = `${moodleBase}/mod/lti/services.php/profile/${regKey}`;
  return {
    '@context': ['http://purl.imsglobal.org/ctx/lti/v2/ToolConsumerProfile', { tcp: id + '#' }], '@type': 'ToolConsumerProfile', '@id': id, guid: regKey,
    service_offered: [{ '@type': 'RestService', '@id': 'tcp:ToolProxy.collection', endpoint: `${moodleBase}/mod/lti/services.php/toolproxy`, format: ['application/vnd.ims.lti.v2.toolproxy+json'], action: ['POST'] }],
  };
}
function authFields(header) {
  const auth = new URLSearchParams();
  for (const pair of header.slice(6).split(', ')) { const [k, v] = pair.split('='); auth.set(decodeURIComponent(k), decodeURIComponent(v.slice(1, -1))); }
  return auth;
}
before(async () => {
  // A fake Moodle: profile service plus a tool proxy service that validates like the real one.
  moodle = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    seen.push({ method: req.method, url: req.url, headers: req.headers, raw });
    if (req.url.startsWith('/mod/lti/services.php/profile/')) {
      assert.equal(new URL(req.url, 'http://x').searchParams.get('lti_version'), 'LTI-2p0'); // spec: provider appends lti_version
      // Real Moodle answers 400 unless Accept is exactly the profile media type.
      if (req.headers.accept !== 'application/vnd.ims.lti.v2.toolconsumerprofile+json') { res.writeHead(400); return res.end('No handler found'); }
      if (mode === 'profile-500') { res.writeHead(500); return res.end('boom'); }
      if (mode === 'no-service') { const p = profile(); p.service_offered = []; res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(p)); }
      if (mode === 'service-elsewhere') { const p = profile(); p.service_offered[0].endpoint = 'https://elsewhere.invalid/toolproxy'; return res.end(JSON.stringify(p)); }
      res.setHeader('Content-Type', 'application/vnd.ims.lti.v2.toolconsumerprofile+json'); return res.end(JSON.stringify(profile()));
    }
    if (req.url === '/mod/lti/services.php/toolproxy' && req.method === 'POST') {
      assert.equal(req.headers['content-type'], 'application/vnd.ims.lti.v2.toolproxy+json');
      const auth = authFields(req.headers.authorization);
      assert.equal(auth.get('oauth_consumer_key'), regKey);
      assert.equal(auth.get('oauth_body_hash'), createHash('sha1').update(raw).digest('base64'));
      assert.equal(auth.get('oauth_signature'), oauthSignature('POST', moodleBase + req.url, auth, regPassword));
      const proxy = JSON.parse(raw);
      const unknown = proxy.security_contract.tool_service.filter(s => s.service !== 'tcp:ToolProxy.collection');
      if (unknown.length) {
        if (mode === 'unfixed') { res.writeHead(500); return res.end('Exception - TypeError: Argument #1 must be of type object, null given'); }
        res.writeHead(400); return res.end();
      }
      res.writeHead(201, { 'Content-Type': 'application/vnd.ims.lti.v2.toolproxy.id+json' });
      return res.end(JSON.stringify({ '@type': 'ToolProxy', tool_proxy_guid: regKey }));
    }
    res.writeHead(404); res.end();
  });
  moodleBase = await listen(moodle);
});
beforeEach(() => { mode = 'ok'; seen = []; });
after(async () => { await close(moodle); });

// Each test gets a harness on a fresh port so PUBLIC_URL (and so signed URLs) match.
async function start(state) {
  const d = mkdtempSync(join(tmpdir(), 'lti2-run-'));
  if (state) writeFileSync(join(d, 'state.json'), JSON.stringify(state));
  const server = http.createServer(); const port = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); await close(server);
  const harness = createHarness({ baseUrl: `http://127.0.0.1:${port}`, token: admin, dataDir: d });
  await new Promise(r => harness.server.listen(port, '127.0.0.1', r));
  return { harness, url: `http://127.0.0.1:${port}`, dir: d, stop: async () => { await close(harness.server); rmSync(d, { recursive: true, force: true }); } };
}
const api = (t, path, data, method = 'POST') => fetch(t.url + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin}` }, body: data ? JSON.stringify(data) : undefined });
function form(t, id, extra = {}, { sign = false, tamper = false } = {}) {
  const params = new URLSearchParams({ lti_message_type: 'ToolProxyRegistrationRequest', lti_version: 'LTI-2p0', reg_key: regKey, reg_password: regPassword, reg_url: `${t.url}/lti2/register/${id}`, tc_profile_url: `${moodleBase}/mod/lti/services.php/profile/${regKey}`, launch_presentation_return_url: `${moodleBase}/mod/lti/externalregistrationreturn.php?id=4&sesskey=abc`, ...extra });
  const url = `${t.url}/lti2/register/${id}`;
  if (sign) {
    const p = new URLSearchParams({ oauth_consumer_key: regKey, oauth_nonce: extra.nonce ?? 'nonce-' + Math.random(), oauth_timestamp: String(extra.timestamp ?? Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0' });
    p.delete('nonce'); params.delete('nonce'); params.delete('timestamp');
    for (const [k, v] of p) params.set(k, v);
    params.set('oauth_signature', oauthSignature('POST', url, params, regPassword));
    if (tamper) params.set('reg_key', regKey); // key unchanged; body tamper below
    if (tamper) params.set('reg_url', params.get('reg_url') + 'x');
  }
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString() });
}
async function create(t, extra = {}) {
  const r = await api(t, '/api/lti2/registrations', { name: 'Test proxy', origins: [moodleBase], ...extra });
  assert.equal(r.status, 201); return r.json();
}
const stored = async (t, id) => (await api(t, `/api/lti2/registrations/${id}`, undefined, 'GET')).json();

test('buildToolProxy produces a valid proxy shape with the profile prefix', () => {
  const p = buildToolProxy({ base: 'https://tool.example:8444', name: 'X', profile: profile(), tcProfileUrl: 'https://m/p', toolServices: ['tcp:ToolProxy.collection', 'tcp:NoSuchService'], sharedSecret: 's' });
  assert.equal(p['@context'][1].tcp, profile()['@context'][1].tcp);
  assert.equal(p.security_contract.shared_secret, 's');
  assert.deepEqual(p.security_contract.tool_service.map(s => s.service), ['tcp:ToolProxy.collection', 'tcp:NoSuchService']);
  const handler = p.tool_profile.resource_handler[0];
  assert.equal(handler.message[0].message_type, 'basic-lti-launch-request');
  assert.ok(p.tool_profile.product_instance.product_info.product_family.vendor.code);
  assert.equal(p.tool_profile.base_url_choice[0].default_base_url, 'https://tool.example:8444');
});
test('service endpoint is read from the profile and defaults/overrides parse', () => {
  assert.equal(serviceEndpoint(profile(), 'ToolProxy.collection'), `${moodleBase}/mod/lti/services.php/toolproxy`);
  assert.equal(serviceEndpoint({}, 'ToolProxy.collection'), undefined);
  assert.deepEqual(parseToolServices(undefined), ['tcp:ToolProxy.collection']);
  assert.deepEqual(parseToolServices('tcp:A\ntcp:B, tcp:A'), ['tcp:A', 'tcp:B']);
});
test('redaction hides shared secret from captures', () => {
  const r = redactRegistration({ id: 1, sharedSecret: 'x', toolProxy: { security_contract: { shared_secret: 'x', tool_service: [] } } });
  assert.equal(r.sharedSecret, undefined); assert.equal(r.toolProxy.security_contract.shared_secret, '[redacted]');
});

test('end to end: unsigned Moodle-style registration is accepted and captured', async () => {
  const t = await start();
  try {
    const r = await create(t);
    assert.equal(r.registrationUrl, `${t.url}/lti2/register/${r.id}`);
    const res = await form(t, r.id);
    assert.equal(res.status, 303);
    const loc = new URL(res.headers.get('location'));
    assert.equal(loc.origin, moodleBase); assert.equal(loc.searchParams.get('status'), 'success');
    assert.equal(loc.searchParams.get('id'), '4'); assert.equal(loc.searchParams.get('sesskey'), 'abc');
    const s = await stored(t, r.id);
    assert.equal(s.status, 'success'); assert.equal(s.guid, regKey); assert.equal(s.response.status, 201);
    assert.equal(s.request.reg_password, undefined); assert.equal(s.toolProxy.security_contract.shared_secret, '[redacted]');
    assert.equal(s.sharedSecret, undefined);
    assert.doesNotMatch(JSON.stringify(s), new RegExp(regPassword));
    const listed = await (await api(t, '/api/lti2/registrations', undefined, 'GET')).json();
    assert.equal(listed.length, 1);
    assert.equal((await form(t, r.id)).status, 410); // single use
    assert.equal((await api(t, `/api/lti2/registrations/${r.id}`, undefined, 'DELETE')).status, 200);
    assert.equal((await api(t, `/api/lti2/registrations/${r.id}`, undefined, 'GET')).status, 404);
  } finally { await t.stop(); }
});
test('an unknown service is sent as configured and a 400 shows as rejected', async () => {
  const t = await start();
  try {
    const r = await create(t, { toolServices: ['tcp:NoSuchService'] });
    const res = await form(t, r.id);
    const loc = new URL(res.headers.get('location'));
    assert.equal(loc.searchParams.get('status'), 'failure'); assert.match(loc.searchParams.get('lti_errormsg'), /HTTP 400/);
    const s = await stored(t, r.id);
    assert.equal(s.status, 'rejected'); assert.equal(s.response.status, 400);
    assert.deepEqual(s.toolProxy.security_contract.tool_service.map(x => x.service), ['tcp:NoSuchService']);
  } finally { await t.stop(); }
});
test('an unfixed platform 500 body is shown, not hidden', async () => {
  const t = await start();
  try {
    mode = 'unfixed';
    const r = await create(t, { toolServices: 'tcp:NoSuchService' });
    const loc = new URL((await form(t, r.id)).headers.get('location'));
    assert.match(loc.searchParams.get('lti_errormsg'), /HTTP 500.*TypeError/);
    const s = await stored(t, r.id);
    assert.equal(s.response.status, 500); assert.match(s.response.body, /TypeError/);
  } finally { await t.stop(); }
});
test('profile failures redirect with failure and keep the captured error', async () => {
  const t = await start();
  try {
    for (const [m, text] of [['profile-500', /Profile fetch returned HTTP 500/], ['no-service', /does not offer the tool proxy/], ['service-elsewhere', /service origin is not trusted/]]) {
      mode = m; const r = await create(t);
      const loc = new URL((await form(t, r.id)).headers.get('location'));
      assert.equal(loc.searchParams.get('status'), 'failure'); assert.match(loc.searchParams.get('lti_errormsg'), text);
      assert.equal((await stored(t, r.id)).status, 'failed');
    }
  } finally { await t.stop(); }
});
test('a profile URL on an untrusted origin is refused without fetching', async () => {
  const t = await start();
  try {
    const r = await create(t);
    const res = await form(t, r.id, { tc_profile_url: 'https://evil.invalid/mod/lti/services.php/profile/x' });
    assert.equal(res.status, 400); assert.match(await res.text(), /Profile URL origin is not trusted/);
    assert.equal(seen.length, 0);
    const bad = await form(t, (await create(t)).id, { launch_presentation_return_url: 'https://evil.invalid/return' });
    assert.equal(bad.status, 400); assert.equal(seen.length, 0);
    const refused = await stored(t, r.id); assert.equal(refused.status, 'ready'); assert.match(refused.lastRefusal.error, /not trusted/);
  } finally { await t.stop(); }
});
test('signed requests: valid accepted; bad signature, stale timestamp and replay rejected', async () => {
  const t = await start();
  try {
    const ok = await create(t); const nonce = 'fixed-nonce';
    assert.equal((await form(t, ok.id, { nonce }, { sign: true })).status, 303);
    // Replay on a fresh registration is independent, so replay the same registration's nonce directly.
    const again = await create(t);
    const bad = await form(t, again.id, {}, { sign: true, tamper: true });
    assert.equal(bad.status, 401); assert.match(await bad.text(), /Invalid OAuth signature/);
    const stale = await form(t, again.id, { timestamp: Math.floor(Date.now() / 1000) - 3600 }, { sign: true });
    assert.equal(stale.status, 401); assert.match(await stale.text(), /timestamp/);
    assert.equal(seen.filter(s => s.method === 'POST').length, 1); // only the one valid registration reached Moodle
  } finally { await t.stop(); }
});
test('replayed nonce is rejected', async () => {
  const t = await start();
  try {
    const a = await create(t); const url = `${t.url}/lti2/register/${a.id}`;
    const params = new URLSearchParams({ lti_message_type: 'ToolProxyRegistrationRequest', lti_version: 'LTI-2p0', reg_key: regKey, reg_password: regPassword, reg_url: url, tc_profile_url: `${moodleBase}/mod/lti/services.php/profile/${regKey}`, launch_presentation_return_url: `${moodleBase}/r`, oauth_consumer_key: regKey, oauth_nonce: 'n1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0' });
    params.set('oauth_signature', oauthSignature('POST', url, params, regPassword));
    const send = () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString() });
    const first = await send(); assert.equal(first.status, 303);
    // Reset the single-use flag so only the replay defence is under test.
    t.harness.store.data.lti2[0].status = 'ready';
    const second = await send(); assert.equal(second.status, 401); assert.match(await second.text(), /Replayed OAuth nonce/);
  } finally { await t.stop(); }
});
test('requireSignature refuses unsigned requests', async () => {
  const t = await start();
  try {
    const r = await create(t, { requireSignature: true });
    const res = await form(t, r.id); assert.equal(res.status, 401);
  } finally { await t.stop(); }
});
test('management API needs authentication and unknown ids 404', async () => {
  const t = await start();
  try {
    assert.equal((await fetch(t.url + '/api/lti2/registrations')).status, 401);
    assert.equal((await fetch(`${t.url}/lti2/register/nope`, { method: 'POST', body: '' })).status, 404);
  } finally { await t.stop(); }
});
test('an existing state.json without lti2 data loads unchanged', async () => {
  const first = await start(); const file = join(first.dir, 'state.json');
  const { readFileSync } = await import('node:fs');
  const old = JSON.parse(readFileSync(file, 'utf8')); delete old.lti2; old.consumers.push({ id: 'c', name: 'Old', key: 'k', secret: 's', origins: [] });
  await first.stop();
  const t = await start(old);
  try {
    assert.deepEqual(await (await api(t, '/api/lti2/registrations', undefined, 'GET')).json(), []);
    assert.equal((await (await api(t, '/api/consumers', undefined, 'GET')).json())[0].name, 'Old');
  } finally { await t.stop(); }
});
