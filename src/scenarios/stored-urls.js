/**
 * Stored-URL upgrade check: save the service URLs a platform sent, upgrade the platform, then use
 * the same URLs again without a new launch. A redirect, 404 or changed URL is a failure.
 *
 * It only uses the harness API, so what is sent is what the harness stored.
 */
import { AGS, SCOPE, insist } from '../protocol.js';

export const STATE_VERSION = 1;
// Different scores for each step and target, so a read-back shows which write it is seeing.
const SCORES = { before: { activity: 41, created: 42, outcomes: 43 }, after: { activity: 71, created: 72, outcomes: 73 } };
const LABELS = { activity: 'Activity line item', created: 'Created line item', outcomes: 'LTI 1.1 Basic Outcomes', token: 'Token URL' };
// Asking only for this scope is refused by the token endpoint itself, so no other URL is called.
const PROBE_SCOPE = 'urn:lti-test-harness:token-url-probe';

export function harnessClient(base, token) {
  async function call(path, data) {
    const r = await fetch(base.replace(/\/$/, '') + path, { method: data ? 'POST' : 'GET', redirect: 'manual', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
    let body; try { body = await r.json(); } catch { body = {}; }
    return { status: r.status, body };
  }
  async function get(path) {
    const { status, body } = await call(path);
    insist(status === 200, `Harness GET ${path} failed (${status}): ${body.error || 'no detail'}`, status);
    return body;
  }
  return {
    launches: () => get('/api/launches'),
    platforms: () => get('/api/platforms'),
    // A refusal is part of the result, so it is returned and not thrown.
    async action(id, input) {
      const { status, body } = await call(`/api/launches/${encodeURIComponent(id)}/actions`, input);
      return status === 200 ? body : { error: body.error || `Harness returned ${status}` };
    },
  };
}

const endpoint = l => l.claims[AGS + 'endpoint'] || {};
const usable = {
  lti13: l => l.version === '1.3' && l.messageType === 'LtiResourceLinkRequest' && typeof l.claims.sub === 'string' && endpoint(l).lineitem && endpoint(l).lineitems && endpoint(l).scope?.includes(SCOPE.score),
  lti11: l => l.version === '1.1' && l.claims.lis_outcome_service_url && l.claims.lis_result_sourcedid,
};
const NEEDS = {
  lti13: 'an LTI 1.3 resource link launch by a user, with an activity line item and permission to send scores and manage line items',
  lti11: 'an LTI 1.1 launch by a student with an outcome service',
};

function pickLaunch(launches, kind, id) {
  const launch = id ? launches.find(l => l.id === id) : launches.findLast(usable[kind]);
  insist(launch, id ? `Launch ${id} is not in the harness` : `No usable launch: first make ${NEEDS[kind]}`);
  insist(usable[kind](launch), `Launch ${launch.id} is not ${NEEDS[kind]}`);
  return launch;
}

const withPath = (url, suffix) => { const u = new URL(url); u.pathname = u.pathname.replace(/\/$/, '') + suffix; return u.href; };
const near = (a, b) => Math.abs(a - b) < 0.0001;

// The harness's own messages for a refused or unusable token answer. A refusal by a service URL comes back as a response instead.
const TOKEN_ERRORS = /^(Upstream HTTP|Upstream returned invalid JSON|Invalid platform token|Platform did not grant)/;

// Why one service call did not work, or null. The request must have gone to exactly the stored URL.
function problemWith(result, url) {
  if (result.error) return TOKEN_ERRORS.test(result.error) ? `Token request failed: ${result.error}` : result.error;
  if (result.request.url !== url) return `Request went to ${result.request.url}, not the stored URL`;
  const response = result.response ?? result;
  if (response.status < 200 || response.status >= 300) {
    const detail = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
    return `${response.stage === 'token' ? 'Token request' : 'Platform'} returned ${response.status}: ${detail.slice(0, 300)}`;
  }
  return null;
}

/** Sends a score to a stored line item URL and reads the line item and the result back. */
async function checkLineitem(client, launch, url, wanted) {
  const id = launch.id; const sub = launch.claims.sub;
  const found = { url, works: false };
  const act = async (input, expected) => {
    const result = await client.action(id, { ...input, lineitemUrl: url });
    const problem = problemWith(result, expected);
    insist(!problem, `${input.action}: ${problem}`);
    return result.response;
  };
  const current = async () => {
    const response = await act({ action: 'results' }, withPath(url, '/results'));
    insist(Array.isArray(response.body), 'results: the platform did not return a list');
    const result = response.body.find(r => String(r.userId) === sub);
    // AGS 2.0: resultMaximum is 1 when the platform leaves it out.
    const score = typeof result?.resultScore === 'number' ? result.resultScore / (result.resultMaximum ?? 1) * 100 : null;
    return { score, scoreOf: result?.scoreOf };
  };
  try {
    found.reportedId = (await act({ action: 'lineitem' }, url)).body?.id;
    const previous = (await current()).score;
    // A repeated run must still change the grade, or the read-back proves nothing.
    const scoreGiven = previous !== null && near(previous, wanted) ? wanted + 1 : wanted;
    await act({ action: 'score', scoreGiven, scoreMaximum: 100 }, withPath(url, '/scores'));
    const after = await current();
    insist(after.score !== null && near(after.score, scoreGiven), `read-back: sent ${scoreGiven} of 100 but read ${after.score ?? 'no result'}`);
    return { ...found, works: true, score: scoreGiven, ...(after.scoreOf ? { scoreOf: after.scoreOf } : {}) };
  } catch (err) {
    if (!err.status) throw err;
    return { ...found, problem: err.message };
  }
}

const escapeXML = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

/** Sends an LTI 1.1 grade to the stored outcome URL and reads it back. */
async function checkOutcomes(client, launch, wanted) {
  const url = launch.claims.lis_outcome_service_url;
  const found = { url, works: false };
  const read = async () => {
    const result = await client.action(launch.id, { action: 'pox-message', serviceUrl: url, messageType: 'readResultRequest', messageBody: `<resultRecord><sourcedGUID><sourcedId>${escapeXML(launch.claims.lis_result_sourcedid)}</sourcedId></sourcedGUID></resultRecord>` });
    const problem = problemWith(result, url) ?? (result.codeMajor === 'success' ? null : `${result.codeMajor ?? 'no status'}: ${result.description ?? 'not a POX response'}`);
    insist(!problem, `readResult: ${problem}`);
    const text = result.body.match(/<(?:\w+:)?textString\b[^>]*>\s*([^<]*?)\s*</)?.[1];
    return text ? Number(text) * 100 : null;
  };
  try {
    const previous = await read();
    const score = previous !== null && near(previous, wanted) ? wanted + 1 : wanted;
    const sent = await client.action(launch.id, { action: 'outcome', scoreGiven: score });
    const problem = problemWith(sent, url) ?? (sent.success ? null : 'The platform did not report success');
    insist(!problem, `replaceResult: ${problem}`);
    const now = await read();
    insist(now !== null && near(now, score), `read-back: sent ${score} of 100 but read ${now ?? 'no result'}`);
    return { ...found, works: true, score };
  } catch (err) {
    if (!err.status) throw err;
    return { ...found, problem: err.message };
  }
}

/** The token URL is checked alone first; the line item checks then show that it still issues tokens. */
async function checkToken(client, launch, lineitemUrl, url) {
  const result = await client.action(launch.id, { action: 'lineitem', lineitemUrl, scope: PROBE_SCOPE });
  if (result.error) return { url, works: false, problem: result.error };
  const { stage, status, body } = result.response;
  if (stage === 'token' && status === 400 && body?.error === 'invalid_scope') return { url, works: true };
  return { url, works: false, problem: `Expected the token URL to refuse an unknown scope with invalid_scope, got ${status}: ${JSON.stringify(body).slice(0, 300)}` };
}

async function tokenURL(client, launch) {
  const platform = (await client.platforms()).find(p => p.id === launch.platformId);
  insist(platform, 'The platform registration of the LTI 1.3 launch was removed');
  return platform.tokenUrl;
}

const report = targets => ({ passed: Object.values(targets).every(t => t.works), rows: Object.entries(targets).map(([key, t]) => ({ key, name: LABELS[key], ...t })) });

/** Run before the upgrade. `state` is what the "after" step needs; it holds no secrets. */
export async function captureStoredUrls(client, { lti13, lti11, label = 'Upgrade test column' } = {}) {
  const launches = await client.launches();
  const modern = pickLaunch(launches, 'lti13', lti13);
  const legacy = pickLaunch(launches, 'lti11', lti11);
  const activity = endpoint(modern).lineitem;
  const token = await tokenURL(client, modern);

  const created = await client.action(modern.id, { action: 'create-lineitem', label });
  const createdId = created.response?.body?.id;
  insist(created.success && typeof createdId === 'string', `Could not create a line item: ${created.error || JSON.stringify(created.response)}`, 502);

  const targets = {
    activity: await checkLineitem(client, modern, activity, SCORES.before.activity),
    created: await checkLineitem(client, modern, createdId, SCORES.before.created),
    outcomes: await checkOutcomes(client, legacy, SCORES.before.outcomes),
    token: await checkToken(client, modern, activity, token),
  };
  const state = {
    version: STATE_VERSION, savedAt: new Date().toISOString(),
    launches: { lti13: modern.id, lti11: legacy.id },
    urls: Object.fromEntries(Object.entries(targets).map(([key, t]) => [key, t.url])),
    reportedIds: { activity: targets.activity.reportedId, created: targets.created.reportedId },
  };
  return { ...report(targets), state };
}

function checkState(state) {
  insist(state && state.version === STATE_VERSION, 'Not a state file from the "before" step');
  for (const key of ['lti13', 'lti11']) insist(typeof state.launches?.[key] === 'string' && state.launches[key], `State file has no ${key} launch`);
  for (const key of Object.keys(LABELS)) insist(typeof state.urls?.[key] === 'string' && state.urls[key], `State file has no ${key} URL`);
}

/** Run after the upgrade. No launch is made: only the URLs saved by the "before" step are used. */
export async function checkStoredUrls(client, state) {
  checkState(state);
  const launches = await client.launches();
  const modern = pickLaunch(launches, 'lti13', state.launches.lti13);
  const legacy = pickLaunch(launches, 'lti11', state.launches.lti11);
  const token = await tokenURL(client, modern);

  // The harness must still hold exactly what was saved: an edit would make the check meaningless.
  const held = { activity: endpoint(modern).lineitem, outcomes: legacy.claims.lis_outcome_service_url, token };
  const changed = key => held[key] !== undefined && held[key] !== state.urls[key]
    ? { url: state.urls[key], works: false, problem: `The harness now holds ${held[key]}, not the saved URL` } : null;

  const targets = {
    activity: changed('activity') ?? await checkLineitem(client, modern, state.urls.activity, SCORES.after.activity),
    created: await checkLineitem(client, modern, state.urls.created, SCORES.after.created),
    outcomes: changed('outcomes') ?? await checkOutcomes(client, legacy, SCORES.after.outcomes),
    token: changed('token') ?? await checkToken(client, modern, state.urls.activity, token),
  };
  if (targets.token.works && [targets.activity, targets.created].every(t => t.problem?.includes('Token request failed'))) {
    targets.token = { ...targets.token, works: false, problem: 'The token URL answers, but no token was issued for either line item' };
  }
  // A platform may answer on the stored URL and name the line item by a new one. That is reported, not failed.
  for (const key of ['activity', 'created']) {
    const id = targets[key].reportedId;
    if (id && id !== state.reportedIds?.[key]) targets[key].movedTo = id;
  }
  return report(targets);
}

/** A plain text result: each stored URL and whether it still works. */
export function formatReport({ passed, rows }) {
  const lines = rows.flatMap(row => [
    `${row.works ? 'WORKS ' : 'FAILS '} ${row.name}`,
    `        ${row.url}`,
    ...(row.score === undefined ? [] : [`        Score sent and read back: ${row.score} of 100`]),
    ...(row.movedTo ? [`        Moved: the platform now names this line item ${row.movedTo}`] : []),
    ...(row.problem ? [`        ${row.problem}`] : []),
  ]);
  return [...lines, passed ? 'PASSED: every stored URL works.' : 'FAILED: at least one stored URL does not work.'].join('\n');
}
