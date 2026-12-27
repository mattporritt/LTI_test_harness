import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { acceptsMediaType, LTI_LINK_TYPE } from '../src/content-item.js';
import { oauthSignature } from '../src/protocol.js';

const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } });
const secret = 'automated-harness-test-token';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const platform = 'https://lms.example.test';
// Like Moodle, the return URL carries query parameters that the signature must cover.
const returnURL = `${platform}/mod/lti/contentitem_return.php?course=2&id=3&sesskey=abc123`;
let harness, base, temp, nonce = 0;

const api = (path, data, method = 'POST') => fetch(base + path, { method, headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
const form = (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(data), redirect: 'manual' });

function request(changes = {}, key = 'shared-secret') {
  const input = { lti_message_type: 'ContentItemSelectionRequest', lti_version: 'LTI-1p0', user_id: 'teacher', oauth_consumer_key: 'legacy-key', oauth_nonce: `selection-${++nonce}`, oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0', oauth_callback: 'about:blank', accept_media_types: LTI_LINK_TYPE, accept_multiple: 'true', content_item_return_url: returnURL, data: 'opaque <&"\'> state', ...changes };
  for (const [name, value] of Object.entries(input)) if (value === undefined) delete input[name];
  input.oauth_signature = oauthSignature('POST', base + '/lti/launch', Object.entries(input), key);
  return input;
}
async function launch(changes) {
  const r = await form('/lti/launch', request(changes));
  assert.equal(r.status, 303, await r.text());
  return r.headers.get('location').split('/').pop();
}
const select = (id, input = {}) => api(`/api/launches/${id}/actions`, { action: 'deep-link', content: 'quiz', title: 'Quiz A', ...input });
async function refused(r, pattern, status = 400) {
  assert.equal(r.status, status);
  assert.match((await r.json()).error, pattern);
}
// Written out here (RFC 5849) so the test does not rely on the code that produced the signature.
function expectedSignature(url, fields) {
  const enc = v => encodeURIComponent(v).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const u = new URL(url);
  const pairs = [...u.searchParams, ...Object.entries(fields).filter(([k]) => k !== 'oauth_signature')].map(([k, v]) => [enc(k), enc(v)]).sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0);
  const text = ['POST', u.origin + u.pathname, pairs.map(p => p.join('=')).join('&')].map(enc).join('&');
  return createHmac('sha1', 'shared-secret&').update(text).digest('base64');
}

before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'lti-harness-content-item-'));
  const reservation = http.createServer(); base = await listen(reservation); await close(reservation);
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  assert.equal((await api('/api/consumers', { name: 'Legacy', key: 'legacy-key', secret: 'shared-secret', serviceOrigins: [platform] })).status, 201);
});
after(async () => { await close(harness.server); rmSync(temp, { recursive: true, force: true }); });

test('a signed selection request returns a signed ContentItemSelection', async () => {
  const id = await launch();
  const r = await select(id); assert.equal(r.status, 200);
  const result = await r.json();
  assert.equal(result.url, returnURL);
  const { fields } = result;
  assert.equal(fields.lti_message_type, 'ContentItemSelection');
  assert.equal(fields.lti_version, 'LTI-1p0');
  assert.equal(fields.data, 'opaque <&"\'> state');
  assert.equal(fields.oauth_consumer_key, 'legacy-key');
  assert.equal(fields.oauth_signature, expectedSignature(returnURL, fields));
  const items = JSON.parse(fields.content_items);
  assert.equal(items['@context'], 'http://purl.imsglobal.org/ctx/lti/v1/ContentItem');
  assert.equal(items['@graph'].length, 1);
  const [item] = items['@graph'];
  assert.equal(item['@type'], 'LtiLinkItem'); assert.equal(item.mediaType, LTI_LINK_TYPE);
  assert.equal(item.title, 'Quiz A'); assert.equal(item.url, base + '/lti/launch');
  assert.deepEqual(item.custom, { harness_content: 'quiz' });
  assert.equal(item.lineItem.scoreConstraints.totalMaximum, 100);

  const saved = harness.store.data.launches.find(l => l.id === id);
  assert.equal(saved.messageType, 'ContentItemSelectionRequest');
  assert.equal(saved.claims.oauth_signature, undefined);
  assert.deepEqual(saved.actions[0].result, { url: returnURL, contentItems: items });
  assert.ok(!JSON.stringify(saved).includes(fields.oauth_signature));
});

test('the browser picker prepares the same signed form, escaped', async () => {
  const id = await launch({ data: undefined, accept_multiple: 'false' });
  const picker = await (await fetch(`${base}/session/${id}`)).text();
  assert.match(picker, /Select test content/);
  assert.doesNotMatch(picker, /Basic Outcomes|Service message|Read roster|Check answer/);
  const html = await (await form(`/session/${id}/actions`, { action: 'deep-link', content: 'echo', title: '<b>"T"</b>' })).text();
  assert.match(html, /action="https:\/\/lms\.example\.test\/mod\/lti\/contentitem_return\.php\?course=2&amp;id=3&amp;sesskey=abc123"/);
  assert.match(html, /name="lti_message_type" value="ContentItemSelection"/);
  assert.match(html, /name="oauth_signature"/);
  assert.match(html, /Return to platform/);
  assert.doesNotMatch(html, /name="data"|<b>/);
});

test('a resource launch with the selected custom parameter shows that content', async () => {
  const id = await launch({ lti_message_type: 'basic-lti-launch-request', resource_link_id: '7', custom_harness_content: 'echo' });
  assert.match(await (await fetch(`${base}/session/${id}`)).text(), /Claims explorer/);
});

test('bad signatures and replayed requests are refused', async () => {
  const count = harness.store.data.launches.length;
  await refused(await form('/lti/launch', request({}, 'wrong-secret')), /Invalid OAuth signature/);
  await refused(await form('/lti/launch', { ...request(), content_item_return_url: `${platform}/elsewhere` }), /Invalid OAuth signature/);
  const unsigned = request(); delete unsigned.oauth_signature;
  await refused(await form('/lti/launch', unsigned), /Invalid OAuth signature/);
  assert.equal(harness.store.data.launches.length, count);

  const input = request();
  assert.equal((await form('/lti/launch', input)).status, 303);
  await refused(await form('/lti/launch', input), /Replayed OAuth nonce/);
  assert.equal(harness.store.data.launches.length, count + 1);
});

test('stale, unknown and incomplete selection requests are refused', async () => {
  const count = harness.store.data.launches.length;
  for (const [changes, pattern] of [
    [{ oauth_timestamp: '1000' }, /timestamp/],
    [{ oauth_consumer_key: 'nobody' }, /Unknown consumer/],
    [{ lti_version: 'LTI-2p0' }, /Unsupported LTI 1.1 or 2.0 message/],
    [{ content_item_return_url: undefined }, /content_item_return_url/],
    [{ content_item_return_url: 'javascript:alert(1)' }, /HTTP\(S\) URL/],
    [{ content_item_return_url: 'not a url' }, /Invalid URL/],
    [{ accept_media_types: undefined }, /accept_media_types/],
    [{ lti_message_type: 'ContentItemUpdateRequest' }, /Unsupported LTI 1.1 or 2.0 message/],
  ]) await refused(await form('/lti/launch', request(changes)), pattern);
  assert.equal(harness.store.data.launches.length, count);
});

test('a tool proxy cannot start a selection', async () => {
  harness.store.data.lti2.push({ id: 'proxy', guid: 'proxy-guid', sharedSecret: 'proxy-secret', status: 'success', origins: [platform] });
  await refused(await form('/lti/launch', request({ lti_version: 'LTI-2p0', oauth_consumer_key: 'proxy-guid' }, 'proxy-secret')), /Unsupported LTI 1.1 or 2.0 message/);
  harness.store.data.lti2.pop();
});

test('untrusted return origins and platforms that refuse LTI links get no response', async () => {
  const untrusted = await launch({ content_item_return_url: 'https://evil.invalid/return' });
  await refused(await select(untrusted), /origin is not registered/);
  const files = await launch({ accept_media_types: 'image/*,text/html' });
  await refused(await select(files), /does not accept/);
});

test('unknown content and other actions on a selection launch are refused', async () => {
  const id = await launch();
  await refused(await select(id, { content: 'other' }), /Unknown content/);
  for (const action of ['answer', 'outcome', 'pox-message', 'members', 'score']) await refused(await api(`/api/launches/${id}/actions`, { action }), /no other actions/);
});

test('accept_media_types follows the Accept header format', () => {
  for (const accept of [LTI_LINK_TYPE, '*/*', 'application/*', `image/*, ${LTI_LINK_TYPE.toUpperCase()};q=0.5`, `${LTI_LINK_TYPE}, */*;q=0`]) assert.equal(acceptsMediaType(accept, LTI_LINK_TYPE), true, accept);
  for (const accept of ['', 'image/*', 'text/html', `${LTI_LINK_TYPE}; q=0, */*`, 'application/*;q=0']) assert.equal(acceptsMediaType(accept, LTI_LINK_TYPE), false, accept);
});
