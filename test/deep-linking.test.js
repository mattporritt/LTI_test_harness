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

const ALL_TYPES = ['ltiResourceLink', 'link', 'html', 'image', 'file'];
const sample = () => ({
  link: { type: 'link', title: 'Harness link', url: `${base}/` },
  html: { type: 'html', title: 'Harness html', html: '<p>Harness <strong>HTML</strong> fragment</p>' },
  image: { type: 'image', title: 'Harness image', url: `${base}/content/sample.png` },
  file: { type: 'file', title: 'Harness file', url: `${base}/content/sample.txt`, mediaType: 'text/plain' },
});
const itemsOf = async response => (await claimsOf(response))[DL + 'content_items'];

test('each new type is returned alone, with default values', async () => {
  const id = await launch({ accept_types: ALL_TYPES });
  for (const [type, expected] of Object.entries(sample())) assert.deepEqual(await itemsOf(await act(id, { type })), [expected]);
  assert.deepEqual(await itemsOf(await act(id, { type: 'link', title: 'Mine' })), [{ ...sample().link, title: 'Mine' }]);
  // Naming the default type keeps the original single item call.
  assert.deepEqual(await itemsOf(await act(id, { type: 'ltiResourceLink', content: 'quiz' })), await itemsOf(await act(id, { content: 'quiz' })));
});

test('each new type carries its own values', async () => {
  const icon = { url: 'https://tool.example.test/i.png', width: 16, height: 16 };
  const items = [
    { type: 'link', title: 'L', text: 'about', url: 'https://tool.example.test/page', icon, thumbnail: icon, embed: { html: '<b>x</b>' }, window: { targetName: 'w', width: 10 }, iframe: { src: 'https://tool.example.test/frame', width: 5, height: 6 } },
    { type: 'html', title: 'H', text: 'about', html: '<i>y</i>' },
    { type: 'image', title: 'I', url: 'https://tool.example.test/a.jpg', icon, thumbnail: icon, width: 40, height: 30 },
    { type: 'file', title: 'F', url: 'https://tool.example.test/a.pdf', mediaType: 'application/pdf', expiresAt: '2030-01-02T03:04:05Z', icon },
    { type: 'link', iframe: {} },
  ];
  const sent = await itemsOf(await act(await launch({ accept_types: ALL_TYPES }), { items }));
  assert.deepEqual(sent.slice(0, 4), items.slice(0, 4));
  // A link's iframe needs a src.
  assert.deepEqual(sent[4].iframe, { src: `${base}/` });
});

test('a type the platform does not accept is refused unless the override is set', async () => {
  const id = await launch({ accept_types: ['html'] });
  for (const type of ['ltiResourceLink', 'link', 'image', 'file']) {
    await refused(await act(id, { type }), new RegExp(`does not accept ${type}`));
    await refused(await act(id, { items: [{ type }] }), new RegExp(`does not accept ${type}`));
    assert.equal((await itemsOf(await act(id, { type, ignoreAcceptTypes: true })))[0].type, type);
  }
  await refused(await act(id, { items: [{ type: 'html' }, { type: 'link' }] }), /does not accept link/);
  await refused(await act(id, {}), /does not accept ltiResourceLink/);
  assert.equal((await itemsOf(await act(id, { ignoreAcceptTypes: true })))[0].type, 'ltiResourceLink');
  await refused(await act(id, { type: 'link', ignoreAcceptTypes: 'yes' }), /true or false/);
  // The override does not lift accept_multiple or the return origin.
  await refused(await act(await launch({ accept_multiple: false }), { items: [{}, {}], ignoreAcceptTypes: true }), /multiple/);
});

test('a file also follows accept_media_types', async () => {
  const id = await launch({ accept_types: ALL_TYPES, accept_media_types: 'image/*,application/pdf' });
  await refused(await act(id, { type: 'file' }), /does not accept text\/plain/);
  assert.equal((await act(id, { type: 'file', ignoreAcceptTypes: true })).status, 200);
  assert.equal((await act(id, { items: [{ type: 'file', url: 'https://tool.example.test/a.pdf', mediaType: 'application/pdf' }, { type: 'link' }] })).status, 200);
});

test('bad values for the new types are refused', async () => {
  const id = await launch({ accept_types: ALL_TYPES });
  for (const [input, pattern] of [
    [{ type: 'video' }, /Unknown item type/], [{ items: [{ type: 'video' }] }, /Unknown item type/], [{ type: 'link', content: 'quiz' }, /only applies to ltiResourceLink/],
    [{ items: [{ type: 'link', custom: {} }] }, /Unknown item field/], [{ items: [{ type: 'html', url: 'https://a.test/' }] }, /Unknown item field/], [{ items: [{ html: 'x' }] }, /Unknown item field/],
    [{ items: [{ type: 'link', url: '' }] }, /url must be an HTTP/], [{ items: [{ type: 'html', html: '' }] }, /html must not be empty/], [{ items: [{ type: 'link', embed: {} }] }, /embed.html/],
    [{ items: [{ type: 'link', iframe: { src: 'javascript:1' } }] }, /iframe.src/], [{ items: [{ type: 'image', width: 0 }] }, /width must be/], [{ items: [{ type: 'image', thumbnail: {} }] }, /thumbnail.url/],
    [{ items: [{ type: 'file', mediaType: 'text' }] }, /mediaType/], [{ items: [{ type: 'file', expiresAt: 'tomorrow' }] }, /expiresAt/], [{ items: [], type: 'link' }, /each item/],
  ]) await refused(await act(id, input), pattern);
});

test('the forms offer accepted types and submit each one', async () => {
  const id = await launch({ accept_types: ['html', 'file'] });
  const page = await (await fetch(`${base}/session/${id}`)).text();
  assert.match(page, /<option value="html" selected>html<\/option>/);
  assert.match(page, /<option value="link" data-unaccepted disabled hidden>link \(not accepted\)<\/option>/);
  assert.match(page, /name="ignoreAcceptTypes"/); assert.match(page, /<script src="\/deep-linking.js">/);
  const script = await fetch(`${base}/deep-linking.js`);
  assert.equal(script.status, 200); assert.match(await script.text(), /data-unaccepted/);

  const submit = async data => (await post(`/session/${id}/actions`, { action: 'deep-link', ...data })).text();
  // The single item form always posts a content value, which the other types do not use.
  assert.deepEqual(formClaims(await submit({ type: 'html', content: 'echo', title: 'Harness activity' }))[DL + 'content_items'], [{ ...sample().html, title: 'Harness activity' }]);
  assert.match(await submit({ type: 'link', content: 'echo', title: 'x' }), /does not accept link/);
  assert.equal(formClaims(await submit({ type: 'link', content: 'echo', title: 'x', ignoreAcceptTypes: 'on' }))[DL + 'content_items'][0].type, 'link');
  // The item fields post their lists even when the type does not use them.
  const lists = { item1_include: 'on', item1_content: 'echo', item1_grade: 'default' };
  for (const [type, expected] of Object.entries(sample())) {
    const sent = formClaims(await submit({ shape: 'items', ...lists, item1_type: type, item1_title: expected.title, ignoreAcceptTypes: 'on' }))[DL + 'content_items'];
    assert.deepEqual(sent, [expected]);
  }
  const extra = formClaims(await submit({ shape: 'items', ...lists, item1_type: 'link', item1_embed: '<b>e</b>', item1_thumbnail: 'https://tool.example.test/t.png', item1_iframe: 'on', item1_iframeSrc: 'https://tool.example.test/f', ignoreAcceptTypes: 'on' }))[DL + 'content_items'][0];
  assert.deepEqual([extra.embed, extra.thumbnail, extra.iframe], [{ html: '<b>e</b>' }, { url: 'https://tool.example.test/t.png' }, { src: 'https://tool.example.test/f' }]);
  assert.match(await submit({ shape: 'items', ...lists, item1_type: 'html', item1_url: 'https://a.test/' }), /Unknown item field/);
});

test('the sample image and file are public', async () => {
  const image = await fetch(`${base}/content/sample.png`);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await image.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
  const file = await fetch(`${base}/content/sample.txt`);
  assert.match(file.headers.get('content-type'), /^text\/plain/);
  assert.match(await file.text(), /sample file/);
});

test('LTI 1.1 sends each type as Content-Item 1.0 and follows accept_media_types', async () => {
  const id = await selection({ accept_media_types: '*/*' });
  const graph = async input => JSON.parse((await fieldsOf(await act(id, input))).content_items)['@graph'];
  const items = [{ type: 'link' }, { type: 'html' }, { type: 'image', width: 40 }, { type: 'file', expiresAt: '2030-01-02T03:04:05Z' }];
  const s = sample();
  assert.deepEqual(await graph({ items }), [
    { '@type': 'ContentItem', mediaType: 'text/html', title: s.link.title, url: s.link.url },
    { '@type': 'ContentItem', mediaType: 'text/html', title: s.html.title, text: s.html.html },
    { '@type': 'ContentItem', mediaType: 'image/png', title: s.image.title, url: s.image.url, placementAdvice: { presentationDocumentTarget: 'embed', displayWidth: 40 } },
    { '@type': 'FileItem', mediaType: 'text/plain', title: s.file.title, url: s.file.url, expiresAt: '2030-01-02T03:04:05Z' },
  ]);
  assert.equal((await graph({ type: 'html' }))[0].mediaType, 'text/html');
  for (const [input, pattern] of [[{ items: [{ type: 'link', embed: { html: 'x' } }] }, /no embed/], [{ items: [{ type: 'link', iframe: { src: s.link.url } }] }, /no iframe src/], [{ items: [{ type: 'html', text: 'x' }] }, /not both/]]) await refused(await act(id, input), pattern);

  const links = await selection();
  await refused(await act(links, { type: 'html' }), /does not accept text\/html/);
  assert.equal((await act(links, { type: 'html', ignoreAcceptTypes: true })).status, 200);
  const images = await selection({ accept_media_types: 'image/*' });
  await refused(await act(images, {}), /does not accept/);
  assert.equal((await act(images, { ignoreAcceptTypes: true })).status, 200);
  const page = await (await fetch(`${base}/session/${images}`)).text();
  assert.match(page, /<option value="image" selected>image<\/option>/);
});

test('a selection launched from a course shows its context and advertised services', async () => {
  const claim = { [LTI + 'context']: { id: '42', title: 'Course <One>', label: 'C1' }, 'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint': { lineitems: `${issuer}/lineitems`, scope: [] } };
  const login = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, login_hint: 'teacher' })}`, { redirect: 'manual' });
  const auth = new URL(login.headers.get('location'));
  const t = Math.floor(Date.now() / 1000);
  const id_token = jwtSign({ iss: issuer, aud: 'client-1', sub: 'teacher', iat: t, exp: t + 300, nonce: auth.searchParams.get('nonce'), [LTI + 'deployment_id']: '1', [LTI + 'version']: '1.3.0', [LTI + 'target_link_uri']: launchURL, [LTI + 'roles']: ['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor'], [LTI + 'message_type']: 'LtiDeepLinkingRequest', [DL + 'deep_linking_settings']: { accept_types: ['link'], deep_link_return_url: issuer + '/return?sesskey=abc' }, ...claim }, key, 'platform-key');
  const r = await post('/lti/launch', { state: auth.searchParams.get('state'), id_token });
  assert.equal(r.status, 303, await r.text());
  const page = await (await fetch(base + r.headers.get('location'))).text();
  const context = page.slice(page.indexOf('Launch context'), page.indexOf('</table>'));
  assert.match(context, /title: Course &lt;One&gt;/); assert.match(context, /not launched from an activity/);
  assert.match(context, /accept_types: link/); assert.match(context, /Instructor/); assert.doesNotMatch(context, /sesskey/);
  assert.match(page, /Read line items/); assert.match(page, /Read roster/);
  const plain = await (await fetch(`${base}/session/${await launch()}`)).text();
  assert.doesNotMatch(plain, /Platform services/);
});

test('the harness platform mode receives each new type', async () => {
  const unescape = value => value.replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  const formOf = html => ({ action: unescape(html.match(/<form[^>]* action="([^"]*)"/)[1]), fields: Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map(m => [unescape(m[1]), unescape(m[2])])) });
  const submit = (url, data) => fetch(url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) });
  const side = await (await api('/api/platform', undefined, 'GET')).json();
  const tool = await (await api('/api/platform/tools', { name: 'Itself', loginUrl: `${base}/lti/login`, redirectUris: [launchURL], jwksUrl: `${base}/.well-known/jwks.json`, clientId: 'self', deploymentId: 'd' })).json();
  const own = await api('/api/platforms', { name: 'Own platform', issuer: side.issuer, clientId: 'self', deploymentIds: ['d'], authUrl: side.authenticationUrl, tokenUrl: side.accessTokenUrl, jwksUrl: side.keysetUrl });
  assert.equal(own.status, 201, await own.text());
  const created = await (await api('/api/platform/launches', { toolId: tool.id, messageType: 'LtiDeepLinkingRequest', deepLinking: { accept_types: ALL_TYPES, accept_multiple: true } })).json();
  const start = formOf(await (await fetch(created.launchUrl)).text());
  const login = await submit(start.action, start.fields);
  const auth = formOf(await (await fetch(login.headers.get('location'))).text());
  const id = (await submit(auth.action, auth.fields)).headers.get('location').split('/').pop();
  const items = Object.values(sample());
  const result = await (await act(id, { items })).json();
  const returned = await submit(result.url, { JWT: result.JWT });
  assert.equal(returned.status, 200, await returned.text());
  const recorded = await (await api(`/api/platform/launches/${created.id}`, undefined, 'GET')).json();
  assert.deepEqual(recorded.deepLinkingResult.contentItems, items);
});
