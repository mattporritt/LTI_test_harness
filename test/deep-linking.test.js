import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { LTI, DL, jwtSign, jwtVerify, publicJwk, oauthSignature } from '../src/protocol.js';

const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } });
const secret = 'automated-harness-test-token';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const lms = 'https://lms.example.test';
let harness, base, temp, platform, issuer, launchURL;

const api = (path, data, method = 'POST') => fetch(base + path, { method, headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
const post = (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data), redirect: 'manual' });

async function launch(settings = {}) {
  const login = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, login_hint: 'teacher' })}`, { redirect: 'manual' });
  const auth = new URL(login.headers.get('location'));
  const t = Math.floor(Date.now() / 1000);
  const id_token = jwtSign({ iss: issuer, aud: 'client-1', sub: 'teacher', iat: t, exp: t + 300, nonce: auth.searchParams.get('nonce'), [LTI + 'deployment_id']: '1', [LTI + 'version']: '1.3.0', [LTI + 'target_link_uri']: launchURL, [LTI + 'roles']: [], [LTI + 'message_type']: 'LtiDeepLinkingRequest', [DL + 'deep_linking_settings']: { accept_types: ['ltiResourceLink'], accept_multiple: true, deep_link_return_url: issuer + '/return', data: 'state-1', ...settings } }, key, 'platform-key');
  const r = await post('/lti/launch', { state: auth.searchParams.get('state'), id_token });
  assert.equal(r.status, 303, await r.text());
  return r.headers.get('location').split('/').pop();
}
async function selection(changes = {}) {
  const input = { lti_message_type: 'ContentItemSelectionRequest', lti_version: 'LTI-1p0', oauth_consumer_key: 'legacy-key', oauth_nonce: randomUUID(), oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0', accept_media_types: 'application/vnd.ims.lti.v1.ltilink', accept_multiple: 'true', content_item_return_url: `${lms}/return?id=3`, ...changes };
  input.oauth_signature = oauthSignature('POST', base + '/lti/launch', Object.entries(input), 'shared-secret');
  const r = await post('/lti/launch', input);
  assert.equal(r.status, 303, await r.text());
  return r.headers.get('location').split('/').pop();
}
const act = (id, input) => api(`/api/launches/${id}/actions`, { action: 'deep-link', ...input });
async function claimsOf(response) {
  assert.equal(response.status, 200, await response.clone().text());
  const { JWT } = await response.json();
  const jwks = await (await fetch(base + '/.well-known/jwks.json')).json();
  return jwtVerify(JWT, jwks, { issuer: 'client-1', audience: issuer });
}
async function fieldsOf(response) {
  assert.equal(response.status, 200, await response.clone().text());
  const { fields } = await response.json();
  assert.equal(fields.oauth_signature, oauthSignature('POST', `${lms}/return?id=3`, Object.entries(fields), 'shared-secret'));
  return fields;
}
async function refused(response, pattern) {
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, pattern);
}
// What the browser's "Return to platform" form would post.
const hidden = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&');
const formClaims = html => JSON.parse(Buffer.from(hidden(html, 'JWT').split('.')[1], 'base64url'));

const full = {
  content: 'quiz', title: 'Full item', text: 'Line one', url: 'https://tool.example.test/resource?x=1',
  custom: { colour: 'blue', empty: '' }, icon: { url: 'https://tool.example.test/icon.png', width: 16, height: 16 },
  window: { targetName: 'harness', width: 800, height: 600, windowFeatures: 'menubar=no' }, iframe: { width: 640, height: 480 },
  lineItem: { scoreMaximum: 42.5, label: 'Quiz grade', resourceId: 'res-1', tag: 'originality', submissionReview: { url: 'https://tool.example.test/review', label: 'Review', custom: { mode: 'review' } } },
};

before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'lti-harness-deep-linking-'));
  platform = http.createServer((req, res) => res.end(JSON.stringify({ keys: [publicJwk(key, 'platform-key')] })));
  issuer = await listen(platform);
  const reservation = http.createServer(); base = await listen(reservation); await close(reservation);
  launchURL = `${base}/lti/launch`;
  harness = createHarness({ baseUrl: base, token: secret, dataDir: temp });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  assert.equal((await api('/api/platforms', { name: 'Platform', issuer, clientId: 'client-1', deploymentIds: ['1'], authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks' })).status, 201);
  assert.equal((await api('/api/consumers', { name: 'Legacy', key: 'legacy-key', secret: 'shared-secret', serviceOrigins: [lms] })).status, 201);
});
after(async () => { await close(harness.server); await close(platform); rmSync(temp, { recursive: true, force: true }); });

test('the single item call is unchanged', async () => {
  const claims = await claimsOf(await act(await launch(), { content: 'quiz', title: 'T'.repeat(300) }));
  assert.deepEqual(claims[DL + 'content_items'], [{ type: 'ltiResourceLink', title: 'T'.repeat(200), url: launchURL, custom: { harness_content: 'quiz' }, lineItem: { scoreMaximum: 100, label: 'Harness grade', resourceId: 'harness-quiz', tag: 'harness', submissionReview: { url: launchURL, label: 'Review harness submission' } } }]);
  assert.equal(claims[DL + 'data'], 'state-1');
  assert.ok(!(DL + 'msg' in claims) && !(DL + 'errormsg' in claims));
});

test('several items carry their own values and grade items', async () => {
  const items = [full, { title: 'No grade', lineItem: false }, {}, { title: '', url: '', lineItem: {} }];
  const sent = (await claimsOf(await act(await launch(), { items })))[DL + 'content_items'];
  assert.equal(sent.length, 4);
  const { content, custom, ...expected } = full;
  assert.deepEqual(sent[0], { type: 'ltiResourceLink', ...expected, custom: { harness_content: 'quiz', ...custom } });
  assert.deepEqual(sent[1], { type: 'ltiResourceLink', title: 'No grade', url: launchURL, custom: { harness_content: 'echo' } });
  assert.equal(sent[2].lineItem.resourceId, 'harness-quiz');
  assert.deepEqual(sent[3], { type: 'ltiResourceLink', custom: { harness_content: 'echo' }, lineItem: { scoreMaximum: 100 } });
});

test('submission review defaults and omitted review URL', async () => {
  const sent = (await claimsOf(await act(await launch(), { items: [{ lineItem: { submissionReview: {} } }, { lineItem: { submissionReview: { url: '' } } }] })))[DL + 'content_items'];
  assert.deepEqual(sent[0].lineItem.submissionReview, { url: launchURL, label: 'Review harness submission' });
  assert.deepEqual(sent[1].lineItem.submissionReview, { label: 'Review harness submission' });
});

test('empty selection, message and error', async () => {
  const id = await launch({ accept_multiple: false, accept_types: ['html'] });
  for (const [input, msg, errormsg] of [[{ items: [] }], [{ msg: 'Cancelled' }, 'Cancelled'], [{ errormsg: 'Broke' }, undefined, 'Broke']]) {
    const claims = await claimsOf(await act(id, input));
    assert.deepEqual(claims[DL + 'content_items'], []);
    assert.equal(claims[DL + 'msg'], msg); assert.equal(claims[DL + 'errormsg'], errormsg);
  }
  const claims = await claimsOf(await act(await launch(), { items: [{}], msg: 'Added' }));
  assert.equal(claims[DL + 'content_items'].length, 1); assert.equal(claims[DL + 'msg'], 'Added');
});

test('accept_lineitem false removes every grade item', async () => {
  const sent = (await claimsOf(await act(await launch({ accept_lineitem: false }), { items: [full, {}] })))[DL + 'content_items'];
  assert.ok(sent.every(item => !('lineItem' in item)));
});

test('raw content items are sent as given, only when asked for', async () => {
  const id = await launch({ accept_multiple: false, accept_types: ['html'] });
  for (const rawContentItems of [[{ type: 'nonsense' }, 5], 'not an array', null, {}]) {
    assert.deepEqual((await claimsOf(await act(id, { rawContentItems })))[DL + 'content_items'], rawContentItems);
  }
});

test('bad items are refused', async () => {
  const id = await launch();
  for (const [input, pattern] of [
    [{ items: 'x' }, /items must be an array/], [{ items: [null] }, /item must be an object/],
    [{ items: Array(21).fill({}) }, /At most 20/], [{ items: [{ colour: 'x' }] }, /Unknown item field/],
    [{ items: [{ content: 'other' }] }, /Unknown content/], [{ items: [{ title: 5 }] }, /title/],
    [{ items: [{ url: 'javascript:alert(1)' }] }, /url must be an HTTP/], [{ items: [{ url: 'nope' }] }, /url must be an HTTP/],
    [{ items: [{ custom: { a: 1 } }] }, /keys and values must be strings/], [{ items: [{ custom: 'novalue' }] }, /key=value/],
    [{ items: [{ icon: {} }] }, /icon.url/], [{ items: [{ window: { width: -1 } }] }, /window.width/], [{ items: [{ iframe: { src: 'x' } }] }, /Unknown iframe field/],
    [{ items: [{ lineItem: null }] }, /lineItem must be an object/], [{ items: [{ lineItem: { scoreMaximum: 0 } }] }, /positive number/],
    [{ items: [{ lineItem: { scoreMaximum: '10' } }] }, /positive number/], [{ items: [{ lineItem: { submissionReview: true } }] }, /submissionReview must be an object/],
    [{ msg: '' }, /msg must not be empty/], [{ errormsg: 7 }, /errormsg/],
    [{ items: [], rawContentItems: [] }, /not both/], [{ items: [], title: 'x' }, /each item/], [{ msg: 'x', content: 'quiz' }, /each item/],
  ]) await refused(await act(id, input), pattern);
});

test('several items need accept_multiple, and items need ltiResourceLink', async () => {
  for (const accept_multiple of [false, undefined]) await refused(await act(await launch({ accept_multiple }), { items: [{}, {}] }), /multiple/);
  await refused(await act(await launch({ accept_types: ['html'] }), { items: [{}] }), /does not accept ltiResourceLink/);
});

test('an untrusted return origin refuses every shape', async () => {
  const id = await launch({ deep_link_return_url: 'https://evil.invalid/return' });
  for (const input of [{ items: [{}] }, { items: [] }, { rawContentItems: [] }, { errormsg: 'x' }]) await refused(await act(id, input), /origin is not registered/);
});

test('the browser forms produce each shape', async () => {
  const id = await launch();
  const submit = async data => (await post(`/session/${id}/actions`, { action: 'deep-link', ...data })).text();
  const page = await (await fetch(`${base}/session/${id}`)).text();
  assert.match(page, /name="item10_include"/); assert.doesNotMatch(page, /name="item11_include"/);
  assert.match(page, /name="rawContentItems"/); assert.match(page, /name="errormsg"/);

  // A browser sends every text field, ticked checkboxes only, and textareas with CRLF line ends.
  const items = formClaims(await submit({ shape: 'items', item1_include: 'on', item1_content: 'quiz', item1_title: 'First', item1_text: '', item1_url: '', item1_custom: 'a=1\r\nb=x=y', item1_grade: 'custom', item1_scoreMaximum: '7', item1_label: '', item1_resourceId: 'r', item1_tag: '', item1_review: 'on', item1_reviewUrl: '', item1_window: 'on', item1_windowWidth: '300', item1_iframeWidth: '9', item2_title: 'Not included', item10_include: 'on', item10_title: 'Tenth', item10_grade: 'none', item10_iframe: 'on' }))[DL + 'content_items'];
  assert.deepEqual(items, [
    { type: 'ltiResourceLink', title: 'First', url: launchURL, custom: { harness_content: 'quiz', a: '1', b: 'x=y' }, window: { width: 300 }, lineItem: { scoreMaximum: 7, resourceId: 'r', submissionReview: { url: launchURL, label: 'Review harness submission' } } },
    { type: 'ltiResourceLink', title: 'Tenth', url: launchURL, custom: { harness_content: 'echo' }, iframe: {} },
  ]);
  const both = formClaims(await submit({ shape: 'items', item1_include: 'on', msg: 'With items', errormsg: 'And an error' }));
  assert.equal(both[DL + 'content_items'].length, 1); assert.equal(both[DL + 'msg'], 'With items'); assert.equal(both[DL + 'errormsg'], 'And an error');
  const none = formClaims(await submit({ shape: 'none', msg: '', errormsg: 'Nope' }));
  assert.deepEqual(none[DL + 'content_items'], []); assert.equal(none[DL + 'errormsg'], 'Nope'); assert.ok(!(DL + 'msg' in none));
  assert.deepEqual(formClaims(await submit({ shape: 'raw', rawContentItems: '[{"type":"x"}]', msg: '', errormsg: '' }))[DL + 'content_items'], [{ type: 'x' }]);
  assert.match(await submit({ shape: 'raw', rawContentItems: '[' }), /must be JSON/);
  assert.match(await submit({ shape: 'other' }), /Unknown response shape/);
  const json = await fetch(`${base}/session/${id}/actions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'deep-link', shape: 'none', msg: 5 }) });
  assert.equal(json.status, 400);
  assert.match(await submit({ shape: 'items', item1_include: 'on', item1_grade: 'custom', item1_scoreMaximum: 'abc' }), /positive number/);
});

test('LTI 1.1 returns the same shapes as Content-Item 1.0', async () => {
  const id = await selection();
  const { iframe, window, content, custom, ...rest } = full;
  const fields = await fieldsOf(await act(id, { items: [{ ...rest, content, custom, window: { targetName: 'harness', width: 800, height: 600 } }, { lineItem: false, iframe: {} }], msg: 'Two' }));
  assert.equal(fields.lti_msg, 'Two');
  const [first, second] = JSON.parse(fields.content_items)['@graph'];
  assert.deepEqual(first, {
    '@type': 'LtiLinkItem', mediaType: 'application/vnd.ims.lti.v1.ltilink', title: 'Full item', text: 'Line one', url: full.url, custom: { harness_content: 'quiz', colour: 'blue', empty: '' },
    icon: { '@id': full.icon.url, width: 16, height: 16 }, placementAdvice: { presentationDocumentTarget: 'window', windowTarget: 'harness', displayWidth: 800, displayHeight: 600 },
    lineItem: { '@type': 'LineItem', reportingMethod: 'http://purl.imsglobal.org/ctx/lis/v2p1/Result#totalScore', label: 'Quiz grade', tag: 'originality', submissionReview: full.lineItem.submissionReview, assignedActivity: { activityId: 'res-1' }, scoreConstraints: { '@type': 'NumericLimits', normalMaximum: 42.5, totalMaximum: 42.5 } },
  });
  assert.equal(second.lineItem, undefined); assert.deepEqual(second.placementAdvice, { presentationDocumentTarget: 'iframe' });
  assert.equal(harness.store.data.launches.find(l => l.id === id).actions.at(-1).result.lti_msg, 'Two');

  const empty = await fieldsOf(await act(id, { errormsg: 'Broke' }));
  assert.equal(empty.lti_errormsg, 'Broke'); assert.deepEqual(JSON.parse(empty.content_items)['@graph'], []);
  assert.equal((await fieldsOf(await act(id, { rawContentItems: 'broken' }))).content_items, '"broken"');
  const page = await (await post(`/session/${id}/actions`, { action: 'deep-link', shape: 'none', msg: 'Bye' })).text();
  assert.equal(hidden(page, 'lti_msg'), 'Bye');
});

test('LTI 1.1 refusals', async () => {
  const id = await selection();
  await refused(await act(id, { items: [{ window: {}, iframe: {} }] }), /not both/);
  await refused(await act(id, { items: [{ window: { windowFeatures: 'x' } }] }), /windowFeatures/);
  await refused(await act(await selection({ accept_multiple: 'false' }), { items: [{}, {}] }), /multiple/);
  const files = await selection({ accept_media_types: 'image/*' });
  await refused(await act(files, { items: [{}] }), /does not accept/);
  assert.equal((await act(files, { items: [] })).status, 200);
});
