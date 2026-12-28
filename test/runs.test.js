import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createHarness } from '../src/server.js';
import { LTI, AGS, NRPS, SCOPE, jwtSign, publicJwk, oauthSignature } from '../src/protocol.js';
import { compareRuns, exportRun, scrub } from '../src/runs.js';

const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } });
const secret = 'automated-harness-test-token';
const keypair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKey = keypair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const CLI = new URL('../src/compare.js', import.meta.url).pathname;
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
let temp, nonce = 0;

// A synthetic platform. `site` changes how it behaves, like a second site or code branch.
const defaults = { prefix: '/mod/lti', members: ['7'], tokenStatus: 200, echo: false };
async function platformServer() {
  const site = { ...defaults };
  let issuer;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [publicJwk(privateKey, 'platform-key')] }));
    if (req.url === '/token') {
      if (site.tokenStatus !== 200) { res.writeHead(site.tokenStatus); return res.end(JSON.stringify({ error: 'invalid_client', echo: raw })); }
      return res.end(JSON.stringify({ access_token: `token-${randomUUID()}`, token_type: 'Bearer', scope: new URLSearchParams(raw).get('scope') }));
    }
    res.setHeader('Set-Cookie', `MoodleSession=${randomUUID()}`);
    res.setHeader('ETag', randomUUID());
    if (req.url.endsWith('/service.php')) {
      res.setHeader('Content-Type', 'application/xml');
      return res.end(`<imsx_POXEnvelopeResponse><imsx_messageIdentifier>${Math.random()}</imsx_messageIdentifier><imsx_codeMajor>success</imsx_codeMajor></imsx_POXEnvelopeResponse>`);
    }
    if (site.echo) { res.writeHead(500); return res.end(JSON.stringify({ debug: req.headers.authorization })); }
    if (req.url.startsWith('/members')) return res.end(JSON.stringify({ members: site.members.map(user_id => ({ user_id, roles: ['Learner'] })) }));
    if (req.method === 'POST') { res.writeHead(204); return res.end(); }
    return res.end(JSON.stringify([{ id: `${issuer}${site.prefix}/services.php/2/lineitems/9/lineitem?type_id=3`, scoreMaximum: 100 }]));
  });
  issuer = await listen(server);
  return { server, site, get issuer() { return issuer; } };
}

async function startHarness(platform, options = {}) {
  const reservation = http.createServer(); const base = await listen(reservation); await close(reservation);
  const harness = createHarness({ baseUrl: base, token: secret, dataDir: mkdtempSync(join(temp, 'data-')), ...options });
  await new Promise(resolve => harness.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  const api = (path, data, method = 'POST') => fetch(base + path, { method, headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const form = (path, data, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(data), redirect: 'manual' });
  const issuer = platform.issuer;
  assert.equal((await api('/api/platforms', { name: 'Platform', issuer, clientId: 'client-1', deploymentIds: ['1'], authUrl: issuer + '/auth', tokenUrl: issuer + '/token', jwksUrl: issuer + '/jwks' })).status, 201);
  assert.equal((await api('/api/consumers', { name: 'Legacy', key: 'legacy-key', secret: 'legacy-shared-secret', serviceOrigins: [issuer] })).status, 201);

  async function launch(scenario, changes = {}) {
    const r = await fetch(`${base}/lti/login?${new URLSearchParams({ iss: issuer, login_hint: 'u', client_id: 'client-1' })}`, { redirect: 'manual' });
    const u = new URL(r.headers.get('location'));
    const t = Math.floor(Date.now() / 1000);
    const services = `${issuer}${platform.site.prefix}/services.php`;
    const claims = { iss: issuer, aud: 'client-1', sub: '7', iat: t, exp: t + 300, nonce: u.searchParams.get('nonce'), [LTI + 'deployment_id']: '1', [LTI + 'version']: '1.3.0', [LTI + 'message_type']: 'LtiResourceLinkRequest', [LTI + 'target_link_uri']: base + '/lti/launch', [LTI + 'roles']: [], [LTI + 'resource_link']: { id: '42', title: 'Activity' }, [LTI + 'context']: { id: '2', title: 'Course' }, [LTI + 'launch_presentation']: { return_url: `${issuer}${platform.site.prefix}/return.php?course=2&sesskey=${nonce++}abc` }, [LTI + 'custom']: { harness_scenario: scenario }, [LTI + 'tool_platform']: { version: platform.site.version || '1' }, [AGS + 'endpoint']: { scope: [SCOPE.lineitem, SCOPE.readonly, SCOPE.score, SCOPE.result], lineitems: `${services}/2/lineitems?type_id=3`, lineitem: `${services}/2/lineitems/9/lineitem?type_id=3` }, [NRPS + 'namesroleservice']: { context_memberships_url: issuer + '/members?type_id=3' }, ...changes };
    const done = await form('/lti/launch', { state: u.searchParams.get('state'), id_token: jwtSign(claims, privateKey, 'platform-key') });
    assert.equal(done.status, 303, await done.text());
    return done.headers.get('location').split('/').pop();
  }
  async function launch11(scenario, changes = {}) {
    const sourcedid = JSON.stringify({ data: { instanceid: '5', userid: '7', typeid: '4', launchid: Math.floor(Math.random() * 1e9) }, hash: randomUUID().replaceAll('-', '') });
    const input = { lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', resource_link_id: '5', user_id: '7', oauth_consumer_key: 'legacy-key', oauth_nonce: `runs-${++nonce}`, oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', lis_outcome_service_url: `${issuer}${platform.site.prefix}/service.php`, lis_result_sourcedid: sourcedid, custom_harness_scenario: scenario, ...changes };
    input.oauth_signature = oauthSignature('POST', base + '/lti/launch', Object.entries(input), 'legacy-shared-secret');
    const done = await form('/lti/launch', input);
    assert.equal(done.status, 303, await done.text());
    return done.headers.get('location').split('/').pop();
  }
  const act = async (id, input) => (await api(`/api/launches/${id}/actions`, input)).json();
  // The same scenarios each time.
  async function run(name, { changes = {}, skip } = {}) {
    assert.equal((await api('/api/run', { run: name }, 'PUT')).status, 200);
    const student = await launch('student', changes);
    for (const input of [{ action: 'answer', answer: 4 }, { action: 'lineitems' }, { action: 'score', scoreGiven: 80 }, { action: 'members' }]) {
      if (input.action !== skip) await act(student, input);
    }
    await act(await launch11('legacy'), { action: 'outcome', scoreGiven: 80 });
    await api('/api/run', { run: null }, 'PUT');
    return (await api(`/api/runs/${encodeURIComponent(name)}`, undefined, 'GET')).json();
  }
  return { harness, base, api, form, launch, launch11, act, run, stop: () => close(harness.server) };
}

let platform, tool, baseline;
before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'lti-harness-runs-'));
  platform = await platformServer();
  tool = await startHarness(platform);
  baseline = await tool.run('baseline');
});
after(async () => { await tool.stop(); await close(platform.server); rmSync(temp, { recursive: true, force: true }); });

async function changed(options, site = {}) {
  Object.assign(platform.site, site);
  try { return compareRuns(baseline, await tool.run(`changed-${++nonce}`, options)); }
  finally { Object.assign(platform.site, defaults, { version: undefined }); }
}
const paths = result => result.differences.map(d => `${d.kind} ${d.path}`);

test('two runs of the same scenarios compare as equal', async () => {
  const result = compareRuns(baseline, await tool.run('again'));
  assert.deepEqual(result.differences, []);
  assert.equal(result.equal, true);
  assert.deepEqual(result.scenarios, ['legacy', 'student']);
});

test('an export holds claims, requests and responses but no credentials', () => {
  const text = JSON.stringify(baseline);
  const [student, legacy] = baseline.launches;
  assert.equal(student.scenario, 'student');
  assert.deepEqual(student.actions.map(a => a.action), ['answer', 'lineitems', 'score', 'members']);
  assert.equal(student.actions[2].result.request.body.scoreGiven, 80);
  assert.equal(student.actions[2].result.response.status, 204);
  assert.match(legacy.actions[0].result.request.body, /replaceResultRequest/);
  assert.doesNotMatch(text, /token-[0-9a-f]{8}-|legacy-shared-secret|client_assertion=ey|MoodleSession|oauth_signature=|BEGIN PRIVATE/);
  assert.ok(!text.includes(secret));
});

test('a changed claim is reported', async () => {
  const result = await changed({ changes: { [LTI + 'context']: { id: '2', title: 'Renamed' } } });
  assert.deepEqual(paths(result), ['changed student[0].claims.context.title']);
  assert.equal(result.differences[0].reference, 'Course');
  assert.equal(result.differences[0].candidate, 'Renamed');
});

test('a missing claim and an extra claim are reported', async () => {
  const result = await changed({ changes: { [LTI + 'context']: undefined, [LTI + 'lis']: { person_sourcedid: 'x' } } });
  assert.ok(paths(result).includes('only-reference student[0].claims.context.title'));
  assert.ok(paths(result).includes('only-candidate student[0].claims.lis.person_sourcedid'));
});

test('a changed service response and a missing action are reported', async () => {
  const members = await changed({}, { members: ['7', '8'] });
  assert.ok(paths(members).includes('only-candidate student[0].actions.members[0].result.response.body.members[1].user_id'));
  assert.ok(members.differences.every(d => d.path.startsWith('student[0].actions.members[0].')));
  const missing = await changed({ skip: 'score' });
  assert.deepEqual([...new Set(missing.differences.map(d => d.path.split('.')[2].replace(/\[0\]$/, '')))], ['score']);
});

test('a broken relationship between ids is reported, and so is a changed type', async () => {
  const other = await changed({ changes: { sub: '8' } });
  assert.ok(paths(other).includes('changed student[0].claims.sub'), paths(other).join('\n'));
  const numeric = structuredClone(baseline);
  numeric.launches[0].claims[LTI + 'context'].id = 2;
  assert.ok(paths(compareRuns(baseline, numeric)).includes('changed student[0].claims.context.id'));
});

test('ids are aliases unless compared exactly, and site versions are ignored by default', async () => {
  const moved = JSON.parse(JSON.stringify(baseline).replaceAll('/lineitems/9/', '/lineitems/31/').replaceAll('"42"', '"43"'));
  assert.equal(compareRuns(baseline, moved).equal, true);
  const strict = compareRuns(baseline, moved, { strictIds: true });
  assert.ok(paths(strict).includes('changed student[0].claims.resource_link.id'));
  const version = await changed({}, { version: '2' });
  assert.equal(version.equal, true);
  assert.equal(version.ignored, 1);
  const shown = compareRuns(baseline, await tool.run('version'), { defaultIgnores: false });
  assert.equal(shown.ignored, 0);
});

test('a path move and another platform origin compare as equal only with a map', async () => {
  const second = await platformServer();
  second.site.prefix = '/ltix';
  const other = await startHarness(second);
  try {
    const candidate = await other.run('candidate');
    const unmapped = compareRuns(baseline, candidate);
    assert.equal(unmapped.equal, false);
    assert.ok(unmapped.differences.every(d => JSON.stringify(d).includes('/ltix')), paths(unmapped).join('\n'));
    assert.deepEqual(compareRuns(baseline, candidate, { map: '/ltix/=/mod/lti/' }).differences, []);
    const viaApi = await (await tool.api('/api/runs/compare', { reference: 'baseline', candidate, map: ['/ltix/=/mod/lti/'] })).json();
    assert.equal(viaApi.equal, true);
  } finally { await other.stop(); await close(second.server); }
});

test('ignore rules hide matching paths and are counted', async () => {
  const candidate = structuredClone(baseline);
  candidate.launches[0].claims[LTI + 'context'].title = 'Renamed';
  const result = compareRuns(baseline, candidate, { ignore: 'context\\.title$' });
  assert.equal(result.equal, true);
  assert.equal(result.ignored, 1);
});

test('unmatched and unlabelled launches are differences', () => {
  const candidate = structuredClone(baseline);
  candidate.launches[1].scenario = 'renamed';
  assert.deepEqual(paths(compareRuns(baseline, candidate)), ['only-reference legacy[0]', 'only-candidate renamed[0]']);
  candidate.launches[1].scenario = null;
  const result = compareRuns(baseline, candidate);
  assert.equal(result.differences[0].kind, 'unlabelled');
  assert.equal(result.equal, false);
});

test('labels can be set and cleared by API and form', async () => {
  const id = await tool.launch(undefined, { [LTI + 'custom']: {} });
  const label = data => tool.api(`/api/launches/${id}/label`, data, 'PUT');
  assert.equal((await label({ run: 'manual', scenario: 'deep link' })).status, 200);
  assert.equal((await (await tool.api('/api/runs/manual', undefined, 'GET')).json()).launches[0].scenario, 'deep link');
  assert.equal((await tool.form(`/session/${id}/label`, { run: 'manual', scenario: '' })).status, 303);
  const listed = (await (await tool.api('/api/runs', undefined, 'GET')).json()).find(r => r.run === 'manual');
  assert.equal(listed.unlabelled, 1);
  assert.equal((await label({ run: null })).status, 200);
  assert.equal((await tool.api('/api/runs/manual', undefined, 'GET')).status, 404);
  assert.equal((await label({})).status, 400);
  assert.equal((await label({ scenario: '<script>' })).status, 400);
  assert.equal((await tool.form(`/session/${id}/label`, { run: 'x' }, { Origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await tool.api('/api/launches/unknown/label', { run: 'x' }, 'PUT')).status, 404);
});

test('forms set the active run, export it and compare runs', async () => {
  const headers = { Authorization: `Basic ${Buffer.from(`admin:${secret}`).toString('base64')}` };
  assert.equal((await tool.form('/admin/run', { run: 'from form' }, headers)).status, 303);
  assert.deepEqual(await (await tool.api('/api/run', undefined, 'GET')).json(), { run: 'from form' });
  await tool.form('/admin/run', { run: '' }, headers);
  const download = await fetch(tool.base + '/admin/runs/baseline', { headers });
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="run-baseline.json"');
  const admin = await (await fetch(tool.base + '/admin', { headers })).text();
  assert.match(admin, /Compare two runs/);
  assert.match(admin, /Export baseline/);
  const equalPage = await (await tool.form('/admin/runs/compare', { reference: 'baseline', candidate: '', candidateExport: await download.text(), map: '', ignore: '' }, headers)).text();
  assert.match(equalPage, /<h2>Equal<\/h2>/);
  const candidate = structuredClone(baseline);
  candidate.launches[0].claims[LTI + 'context'].title = '<b>';
  const different = await (await tool.form('/admin/runs/compare', { reference: 'baseline', candidateExport: JSON.stringify(candidate) }, headers)).text();
  assert.match(different, /1 difference/);
  assert.ok(!different.includes('<b>'));
});

test('run routes refuse missing authentication and bad input', async () => {
  for (const path of ['/api/runs', '/api/runs/baseline', '/api/run', '/admin/runs/baseline']) assert.equal((await fetch(tool.base + path)).status, 401);
  assert.equal((await tool.api('/api/run', { run: 'a/b' }, 'PUT')).status, 400);
  assert.equal((await tool.api('/api/run', { run: 5 }, 'PUT')).status, 400);
  assert.equal((await tool.api('/api/run', { name: 'typo' }, 'PUT')).status, 400);
  assert.equal((await tool.api('/api/runs/none', undefined, 'GET')).status, 404);
  assert.equal((await tool.api('/api/runs/%E0%A4%A', undefined, 'GET')).status, 404);
  const compare = data => tool.api('/api/runs/compare', data);
  assert.equal((await compare({ reference: 'baseline' })).status, 400);
  assert.equal((await compare({ reference: 'baseline', candidate: 'none' })).status, 404);
  assert.equal((await compare({ reference: 'baseline', candidate: {} })).status, 400);
  assert.equal((await compare({ reference: 'baseline', candidate: { ...baseline, launches: [] } })).status, 400);
  assert.equal((await compare({ reference: 'baseline', candidate: { ...baseline, launches: [{}] } })).status, 400);
  assert.equal((await compare({ reference: 'baseline', candidateExport: '{' })).status, 400);
  assert.equal((await compare({ reference: 'baseline', candidate: 'baseline', map: 'no-equals' })).status, 400);
  assert.equal((await compare({ reference: 'baseline', candidate: 'baseline', ignore: '(' })).status, 400);
});

test('the command exits 0 when equal, 1 when different and 2 for bad input', () => {
  const write = (name, data) => { const file = join(temp, name); writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); return file; };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  const candidate = structuredClone(baseline);
  const reference = write('reference.json', baseline);
  assert.equal(run(reference, reference).status, 0);
  candidate.launches[0].claims[LTI + 'context'].title = 'Renamed';
  const different = run(reference, write('candidate.json', candidate));
  assert.equal(different.status, 1);
  assert.match(different.stdout, /CHANGED student\[0\]\.claims\.context\.title: reference "Course" candidate "Renamed"/);
  assert.equal(run(reference, join(temp, 'candidate.json'), '--ignore', 'title$').status, 0);
  assert.equal(JSON.parse(run(reference, join(temp, 'candidate.json'), '--json').stdout).equal, false);
  assert.equal(run(reference).status, 2);
  assert.equal(run(reference, write('broken.json', '{')).status, 2);
  assert.equal(run(reference, join(temp, 'absent.json')).status, 2);
  assert.equal(run(reference, reference, '--unknown').status, 2);
});

test('a call that fails outright is kept in the history and reported', async () => {
  await tool.api('/api/run', { run: 'failing' }, 'PUT');
  platform.site.tokenStatus = 401;
  const id = await tool.launch('student');
  const response = await tool.act(id, { action: 'members' });
  platform.site.tokenStatus = 200;
  await tool.api('/api/run', { run: null }, 'PUT');
  assert.match(response.error, /Upstream HTTP 401/);
  const exported = await (await tool.api('/api/runs/failing', undefined, 'GET')).json();
  const [action] = exported.launches[0].actions;
  assert.equal(action.error.status, 502);
  assert.match(action.error.message, /Upstream HTTP 401/);
  assert.doesNotMatch(JSON.stringify(exported), /client_assertion=ey/);
  // Bad input is refused and is not a platform result.
  await tool.act(id, { action: 'score' });
  assert.equal(tool.harness.store.data.launches.find(l => l.id === id).actions.length, 1);
});

test('exports are redacted even when redaction is off', async () => {
  const unredacted = await startHarness(platform, { redactCredentials: false });
  try {
    platform.site.echo = true;
    await unredacted.api('/api/run', { run: 'echo' }, 'PUT');
    const id = await unredacted.launch('student');
    const shown = await unredacted.act(id, { action: 'members' });
    assert.match(shown.response.body.debug, /Bearer token-/);
    const exported = await (await unredacted.api('/api/runs/echo', undefined, 'GET')).json();
    assert.equal(exported.launches[0].actions[0].result.response.body.debug, 'Bearer [redacted]');
    assert.doesNotMatch(JSON.stringify(exported), /token-[0-9a-f]{8}-/);
  } finally { platform.site.echo = false; await unredacted.stop(); }
});

test('credentials in keys and strings are removed', () => {
  const out = scrub({ access_token: 'abc', 'set-cookie': 'a=b', page: 'Authorization: Bearer abcdefgh123 oauth_signature="abc%3D" client_assertion=eyJa.eyJb.c known-secret-value', token_type: 'Bearer' }, ['known-secret-value']);
  assert.deepEqual(out, { access_token: '[redacted]', 'set-cookie': '[redacted]', page: 'Authorization: Bearer [redacted] oauth_signature="[redacted]" client_assertion=[redacted] [redacted]', token_type: 'Bearer' });
});

test('saved data from before runs still loads', () => {
  const directory = mkdtempSync(join(temp, 'old-'));
  const state = JSON.parse(readFileSync(tool.harness.store.file, 'utf8'));
  delete state.run;
  state.launches = state.launches.map(({ run, scenario, ...l }) => l);
  writeFileSync(join(directory, 'state.json'), JSON.stringify(state));
  const old = createHarness({ token: secret, dataDir: directory });
  assert.equal(old.store.data.launches.length, state.launches.length);
  assert.throws(() => exportRun(old.store.data, 'baseline', old.baseUrl), /Run not found/);
  assert.equal(old.store.addLaunch({ version: '1.1', claims: {} }).run, undefined);
});
