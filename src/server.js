import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Store } from './store.js';
import { dynamicRegistration, registrationForm, registrationControls, registrationReport, platformSummary } from './registration.js';
import { platformMode } from './platform.js';
import { updateLaunchPaths, launchURLs, contentSelectionURL, isLaunchPath, redirectFor, launchedAt } from './launch-paths.js';
import { lti2Registration, redactRegistration, launchRegistration, settingsUrl, parseSettings, DEFAULT_TOOL_SERVICES, SETTINGS_SCOPE, SETTINGS_TYPE, SETTINGS_SIMPLE_TYPE } from './lti2.js';
import { membersRequest } from './members.js';
import { redactResponse, redactor } from './redact.js';
import { clean, entry, pick, responseFields, LOGIN_PARAMETERS, CALLBACK_PARAMETERS, SIGNED_PARAMETERS } from './trace.js';
import { labelName, scenarioOf, listRuns, exportRun, compareRuns, formatDifference, mapStrings, scrub } from './runs.js';
import { SELECTION_REQUEST, checkSelectionRequest, selectionResponse } from './content-item.js';
import { OVERRIDE_SCRIPT, ignoresAcceptTypes, deepLinkingClaims, selectionShape, deepLinkingForm, deepLinkingControls } from './deep-linking.js';
import { SAMPLE_PNG, launchContext, acceptedTypes } from './launch-context.js';
import { LINEITEM_TYPE, UPDATE_FIELDS, scopeOverride, filteredURL, newLineitemIds, lineitemChanges, omissionObservation } from './ags.js';
import { scorePayload, ACTIVITY_PROGRESS, GRADING_PROGRESS } from './score.js';
import { LTI, DL, AGS, NRPS, SCOPE, insist, equal, webURL, jwtSign, jwtParts, jwtVerify, oauthSignature, oauthHeader, publicJwk, formPost, escapeHTML as e } from './protocol.js';

const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
function page(res, title, content, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${e(title)} · LTI harness</title><style>
  :root{font-family:system-ui,sans-serif;color:#202b39;background:#f3f6f9}body{max-width:1000px;margin:36px auto;padding:0 24px}a{color:#125ca5}header{border-bottom:3px solid #237c83;margin-bottom:24px}h1{font-size:1.8rem}section,details{background:white;border:1px solid #cad4df;border-radius:8px;padding:20px;margin:16px 0}label{display:block;margin:12px 0}input,select,textarea,button{font:inherit;padding:9px;border:1px solid #8497ab;border-radius:4px}input:not([type=checkbox]),textarea{display:block;width:min(95%,700px)}textarea{min-height:100px}button{background:#125ca5;color:white;cursor:pointer}button:hover{background:#084376}:focus-visible{outline:3px solid #b24c00;outline-offset:3px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eef2f6;padding:16px}code{overflow-wrap:anywhere}.muted{color:#4a596c}.error{border-left:5px solid #b62727}table{border-collapse:collapse;width:100%}td,th{padding:10px;text-align:left;border-bottom:1px solid #d3dce5}
  </style></head><body><header><p>LTI development tools</p><h1>${e(title)}</h1></header>${content}</body></html>`);
}
const field = (name, label, value = '', type = 'text') => `<label>${e(label)}<input name="${e(name)}" type="${e(type)}" value="${e(value)}"${type === 'number' ? ' step="any"' : ''} required></label>`;
const select = (name, label, values, selected) => `<label>${e(label)}<select name="${e(name)}">${values.map(value => `<option value="${e(value)}"${value === selected ? ' selected' : ''}>${e(value)}</option>`).join('')}</select></label>`;
const optional = (name, label, type = 'text') => `<label>${e(label)}<input name="${e(name)}" type="${e(type)}"></label>`;
const membersFields = select('source', 'Roster', ['context', 'link'], 'context') + '<label>Format<select name="format"><option value="">default (NRPS for context, LIS for link)</option><option value="nrps">NRPS 2.0</option><option value="lis">LIS v2</option></select></label>' + optional('role', 'Role filter (optional)') + optional('limit', 'Page size (optional)', 'number') + optional('rlid', 'Resource link id, rlid (optional)') + optional('membershipsUrl', 'Memberships URL (optional override)') + optional('pageUrl', 'Next page URL (optional)');
const scopeField = '<label>Token scope (test override)<select name="scope"><option value="">default</option>' + Object.values(SCOPE).map(scope => `<option value="${e(scope)}">${e(scope.split('/scope/')[1])}</option>`).join('') + '</select></label>';
const filterFields = optional('resourceLinkId', 'Filter by resource link id (optional)') + optional('resourceId', 'Filter by resource id (optional)') + optional('tag', 'Filter by tag (optional)') + optional('limit', 'Page size (optional)', 'number') + optional('pageUrl', 'Next page URL (optional)');
const updateFields = optional('label', 'New label (blank keeps it)') + '<label>New score maximum (blank keeps it)<input name="scoreMaximum" type="number" step="any"></label>' + optional('resourceId', 'New resource id (blank keeps it)') + optional('tag', 'New tag (blank keeps it)') + optional('omitFields', 'Omit these fields from the PUT (test only, comma separated)');
const pretty = value => `<pre>${e(JSON.stringify(value, null, 2))}</pre>`;
async function body(req, limit = 1024 * 1024) {
  let text = ''; let length = 0;
  for await (const chunk of req) { length += chunk.length; insist(length <= limit, 'Request too large', 413); text += chunk; }
  if ((req.headers['content-type'] || '').startsWith('application/json')) {
    try { const data = JSON.parse(text); insist(data && typeof data === 'object' && !Array.isArray(data), 'Expected object'); return data; }
    catch { insist(false, 'Invalid JSON'); }
  }
  const params = new URLSearchParams(text);
  insist([...new Set(params.keys())].every(k => params.getAll(k).length === 1), 'Duplicate form parameter');
  return Object.fromEntries(params);
}
const now = () => Math.floor(Date.now() / 1000);

export function createHarness(options = {}) {
  const base = (options.baseUrl || process.env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, '');
  insist(webURL(base).pathname === '/', 'PUBLIC_URL must be an origin without a path');
  const token = options.token || process.env.HARNESS_TOKEN;
  insist(typeof token === 'string' && token.length >= 16, 'Set HARNESS_TOKEN to at least 16 characters');
  const store = new Store(options.dataDir || process.env.DATA_DIR || './data', options.maxLaunches || 500);
  const d = store.data;
  const outbound = options.fetch || fetch;
  const launchURL = `${base}/lti/launch`;
  const allowNumericResourceLinkId = options.allowNumericResourceLinkId ?? process.env.ALLOW_NUMERIC_RESOURCE_LINK_ID === 'true';

  // On unless explicitly turned off, for debugging what a platform really echoed.
  const redact = options.redactCredentials ?? process.env.REDACT_CREDENTIALS !== 'false';

  // Private Docker networks and local HTTP are deliberately allowed for test platforms.
  // Every outbound origin must first be trusted by an authenticated operator.
  async function request(url, init = {}, origins) {
    const u = webURL(url);
    insist(origins.includes(u.origin), 'Outbound URL origin is not registered');
    sent.getStore()?.push(redactor(init));
    let result; let text;
    const received = () => ({ status: result.status, headers: Object.fromEntries(result.headers), body: text ?? '' });
    try {
      result = await outbound(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(10000) });
      const chunks = []; let size = 0;
      if (result.body) for await (const chunk of result.body) { size += chunk.length; insist(size <= 2 * 1024 * 1024, 'Upstream response too large', 502); chunks.push(chunk); }
      text = Buffer.concat(chunks).toString();
      insist(result.status < 300 || result.status >= 400, `Upstream redirect refused (${result.status}); stored URLs must remain usable`, 502);
    } catch (err) { throw Object.assign(err, { upstream: true }, result ? { response: received() } : {}); }
    const response = received();
    return redact ? redactResponse(response, init) : response;
  }
  // Records an action. With redaction off, a redacted copy is kept beside it for run exports.
  const sent = new AsyncLocalStorage();
  function record(l, entry) {
    if (!redact) entry.safe = mapStrings(entry.result ?? entry.error, text => sent.getStore().reduce((result, clean) => clean(result), text));
    l.actions.push({ ...entry, at: new Date().toISOString() }); store.save();
  }
  async function requestJSON(url, init, origins) {
    return jsonBody(await request(url, init, origins));
  }
  function jsonBody(r) {
    insist(r.status >= 200 && r.status < 300, `Upstream HTTP ${r.status}: ${r.body.slice(0, 500)}`, 502);
    try { return JSON.parse(r.body); } catch { insist(false, 'Upstream returned invalid JSON', 502); }
  }
  // Values the harness holds that must never appear in a trace.
  const held = () => [token, ...d.consumers.map(c => c.secret), ...d.lti2.map(r => r.sharedSecret)];
  const failureText = err => { const cause = err.cause?.code || (err.name === 'TimeoutError' ? 'timeout' : undefined); return `${err.message}${cause ? ` (${cause})` : ''}`; };
  // A request to the platform, added to `trace` whether or not it works. `check` reads a response and
  // returns fields to record; an `error` field marks the exchange as failed, which keeps the body.
  async function traced(trace, type, url, init, origins, details = {}, check = () => ({})) {
    const step = entry(type, { direction: 'sent', method: init.method || 'GET', url, ...details }, held());
    trace.push(step);
    try {
      const r = await request(url, init, origins);
      const found = r.status >= 200 && r.status < 300 ? check(r) : { error: `Upstream HTTP ${r.status}` };
      Object.assign(step, clean(found, held()), responseFields(r, init, Boolean(found.error), held()));
      return r;
    } catch (err) {
      Object.assign(step, err.response ? responseFields(err.response, init, true, held()) : {}, clean({ error: failureText(err) }, held()));
      throw err;
    }
  }
  // A refused login or launch, kept apart from launches so that nothing treats it as one.
  function refuse(stage, err, context, trace) {
    const status = err.status || (err.code === 'ERR_INVALID_URL' || err instanceof SyntaxError ? 400 : 500);
    d.refusals.push({ id: randomUUID(), at: new Date().toISOString(), stage, status, ...clean({ reason: failureText(err), ...context }, held()), trace });
    store.save();
  }
  // LTI 1.1 POX envelope; `inner` is the already-escaped XML inside imsx_POXBody.
  const poxEnvelope = inner => `<?xml version="1.0" encoding="UTF-8"?><imsx_POXEnvelopeRequest xmlns="http://www.imsglobal.org/services/ltiv1p1/xsd/imsoms_v1p0"><imsx_POXHeader><imsx_POXRequestHeaderInfo><imsx_version>V1.0</imsx_version><imsx_messageIdentifier>${randomUUID()}</imsx_messageIdentifier></imsx_POXRequestHeaderInfo></imsx_POXHeader><imsx_POXBody>${inner}</imsx_POXBody></imsx_POXEnvelopeRequest>`;
  // A service response is clean when it is empty or POX XML with no HTML or PHP notice text mixed in.
  function responseProblems(body) {
    const text = body.trim(); const problems = [];
    if (!text) return problems;
    if (!/^(<\?xml[^>]*\?>\s*)?<(?:\w+:)?imsx_POXEnvelopeResponse\b/.test(text)) problems.push('Body is not a POX envelope response');
    if (/<(?:div|br|p|pre|b|table|html|body)\b/i.test(text)) problems.push('Body contains HTML');
    if (/\b(?:debugging|deprecated|warning|notice|fatal error|stack trace|exception)\b\s*[:(]/i.test(text)) problems.push('Body contains PHP or Moodle debugging text');
    return problems;
  }
  function authorize(req, res) {
    const auth = req.headers.authorization || '';
    const basic = Buffer.from(auth.startsWith('Basic ') ? auth.slice(6) : '', 'base64').toString();
    if (equal(auth, `Bearer ${token}`) || equal(basic, `admin:${token}`)) return;
    res.setHeader('WWW-Authenticate', 'Basic realm="LTI harness administration"');
    insist(false, 'Administrator authentication required', 401);
  }
  function checkOrigin(req) {
    // The API uses non-simple Authorization headers; browser forms use Basic auth.
    insist(!req.headers.origin || req.headers.origin === base, 'Cross-origin management request refused', 403);
    insist(!['cross-site'].includes(req.headers['sec-fetch-site']), 'Cross-site management request refused', 403);
  }
  // Arrays are validated as sent; comma separated strings from forms are trimmed.
  const list = value => Array.isArray(value) ? value : String(value || '').split(',').map(s => s.trim()).filter(Boolean);
  // Validated platform settings, without an id or the duplicate check.
  function platformFields(input, allowPendingDeployment = false) {
    for (const key of ['name', 'issuer', 'clientId', 'authUrl', 'tokenUrl', 'jwksUrl']) insist(typeof input[key] === 'string' && input[key].length, `Missing ${key}`);
    webURL(input.issuer);
    const deploymentIds = list(input.deploymentIds);
    insist((deploymentIds.length || allowPendingDeployment) && deploymentIds.every(s => typeof s === 'string' && s.length), 'At least one deployment ID is required');
    const extra = list(input.serviceOrigins);
    const origins = [...new Set([input.issuer, input.authUrl, input.tokenUrl, input.jwksUrl, ...extra].map(s => webURL(s).origin))];
    return { name: input.name, issuer: input.issuer, clientId: input.clientId, authUrl: input.authUrl, tokenUrl: input.tokenUrl, jwksUrl: input.jwksUrl, deploymentIds, origins };
  }
  function platformData(input) {
    const fields = platformFields(input);
    insist(!d.platforms.some(p => p.issuer === fields.issuer && p.clientId === fields.clientId), 'Issuer/client already registered', 409);
    return { id: randomUUID(), ...fields };
  }
  // Updates keep the record id, so stored launches stay attached. Fields that are not sent keep their value.
  function checkUpdate(current, input, editable, fixed) {
    for (const key of Object.keys(input)) insist(editable.includes(key) || fixed.includes(key), `Unknown field: ${key}`);
    for (const key of fixed) insist(!Object.hasOwn(input, key) || input[key] === current[key], `${key} cannot be changed`);
  }
  function updatePlatform(id, input) {
    const p = d.platforms.find(p => p.id === id); insist(p, 'Platform not found', 404);
    checkUpdate(p, input, ['name', 'authUrl', 'tokenUrl', 'jwksUrl', 'deploymentIds', 'serviceOrigins'], ['issuer', 'clientId']);
    // Without serviceOrigins every trusted origin is kept, so stored service URLs stay usable.
    const next = platformFields({ serviceOrigins: p.origins, ...p, ...input }, !p.deploymentIds.length);
    next.deploymentIds = [...new Set(next.deploymentIds)];
    Object.assign(p, next, { updatedAt: new Date().toISOString() });
    if (p.dynamicRegistration) p.dynamicRegistration.deploymentPending = !p.deploymentIds.length;
    store.save();
    return p;
  }
  function updateConsumer(id, input) {
    const c = d.consumers.find(c => c.id === id); insist(c, 'Consumer not found', 404);
    checkUpdate(c, input, ['name', 'secret', 'serviceOrigins'], ['key']);
    const name = Object.hasOwn(input, 'name') ? input.name : c.name;
    insist(typeof name === 'string' && name.length, 'Missing name');
    // A blank secret keeps the current one, so the edit form never has to show it.
    const secret = input.secret === undefined || input.secret === '' ? c.secret : input.secret;
    insist(typeof secret === 'string', 'Invalid secret');
    const origins = Object.hasOwn(input, 'serviceOrigins') ? [...new Set(list(input.serviceOrigins).map(s => webURL(s).origin))] : c.origins;
    Object.assign(c, { name, secret, origins, updatedAt: new Date().toISOString() });
    store.save();
    return c;
  }
  const platformSide = platformMode({ base, data: d, save: () => store.save(), requestJSON, authorize, checkOrigin, body, page, json, pretty });
  const dynamic = dynamicRegistration({ base, request, platformFields, platforms: d.platforms, launchPaths: () => d.launchPaths, save: () => store.save() });
  const lti2 = lti2Registration({ base, request, registrations: d.lti2, replays: d.replays, save: () => store.save() });
  function setRun(input) {
    insist(Object.hasOwn(input, 'run'), 'Send run');
    d.run = labelName(input.run, 'run'); store.save();
    return { run: d.run ?? null };
  }
  // A field that is not sent keeps its value; empty or null clears it.
  function setLabel(l, input) {
    const changes = ['run', 'scenario'].filter(key => Object.hasOwn(input, key)).map(key => [key, labelName(input[key], key)]);
    insist(changes.length, 'Send run, scenario or both');
    for (const [key, value] of changes) value === undefined ? delete l[key] : l[key] = value;
    store.save();
    return l;
  }
  function compare(input) {
    const side = (value, text, which) => {
      if (typeof text === 'string' && text.trim()) {
        try { return JSON.parse(text); } catch { insist(false, `${which} is not valid JSON`); }
      }
      insist(value, `Choose the ${which.toLowerCase()} run`);
      return typeof value === 'string' ? exportRun(d, value, base) : value;
    };
    return compareRuns(side(input.reference, input.referenceExport, 'Reference'), side(input.candidate, input.candidateExport, 'Candidate'), input);
  }
  function runsSection() {
    const runs = listRuns(d);
    const choose = (name, label) => `<label>${label}<select name="${name}"><option value="">(pasted export)</option>${runs.map(r => `<option value="${e(r.run)}">${e(r.run)}</option>`).join('')}</select></label><label>${label}: or paste an export<textarea name="${name}Export"></textarea></label>`;
    return `<section><h2>Runs</h2><p>New launches are labelled with the active run. Active run: <strong>${e(d.run || 'none')}</strong></p><form method="post" action="/admin/run"><label>Run name (blank stops labelling)<input name="run" value="${e(d.run || '')}"></label><button>Set active run</button></form>
    <ul>${runs.map(r => `<li><a href="/admin/runs/${encodeURIComponent(r.run)}">Export ${e(r.run)}</a>: ${r.launches} launches, scenarios: ${e(r.scenarios.join(', ') || 'none')}${r.unlabelled ? `, ${r.unlabelled} without a scenario` : ''}</li>`).join('') || '<li>No runs yet</li>'}</ul></section>
    <section><h2>Compare two runs</h2><form method="post" action="/admin/runs/compare">${choose('reference', 'Reference')}${choose('candidate', 'Candidate')}<label>URL maps for the candidate (FROM=TO, one per line)<textarea name="map"></textarea></label><label>Ignore paths (regular expressions, one per line)<textarea name="ignore"></textarea></label><label><input type="checkbox" name="strictIds" value="true"> Compare ids exactly</label><button>Compare runs</button></form></section>`;
  }
  function registration() {
    return { name: 'LTI test harness', dynamic_registration_links: `${base}/api/registration-links`, lti2_registrations: `${base}/api/lti2/registrations`, initiate_login_uri: `${base}/lti/login`, redirect_uris: launchURLs(base, d.launchPaths), jwks_uri: `${base}/.well-known/jwks.json`, target_link_uri: launchURL, deep_linking_uri: contentSelectionURL(base, d.launchPaths), messages: ['LtiResourceLinkRequest', 'LtiDeepLinkingRequest', 'LtiSubmissionReviewRequest'], api: `${base}/api`, supported: ['LTI 1.1 basic launch and Basic Outcomes', 'LTI 1.1 content selection (Content-Item 1.0)', 'LTI 1.3', 'Deep Linking 2.0', 'AGS 2.0', 'NRPS 2.0', 'Submission Review 1.0'] };
  }
  function setLaunchPaths(input) {
    d.launchPaths = updateLaunchPaths(d.launchPaths, input); store.save();
    return launchPathsView();
  }
  const launchPathsView = () => ({ ...d.launchPaths, launchUrls: launchURLs(base, d.launchPaths), contentSelectionUrl: contentSelectionURL(base, d.launchPaths) });
  const launchPathsSection = () => `<section><h2>Launch URLs</h2><p>Launches are accepted at these URLs, with any query string. Add them to the tool's redirection URIs in the platform.</p><ul>${launchURLs(base, d.launchPaths).map(url => `<li><code>${e(url)}</code></li>`).join('')}</ul><form method="post" action="/admin/launch-paths">${input('names', 'Launch names (comma separated; each adds /lti/launch/{name})', d.launchPaths.names.join(', '))}${input('contentSelection', 'Content selection name (blank uses /lti/launch)', d.launchPaths.contentSelection ?? '')}<button>Save launch URLs</button></form></section>`;
  const input = (name, label, value, type = 'text') => `<label>${e(label)}<input name="${e(name)}" type="${e(type)}" value="${e(value)}"></label>`;
  const editPlatformForm = p => `<details><summary>Edit platform ${e(p.name)} (${e(p.clientId)})</summary><p>Issuer ${e(p.issuer)} and client ID cannot be changed. Stored launches keep their service URLs, so keep those origins trusted.</p><form method="post" action="/admin/platforms/${e(p.id)}">${field('name', 'Display name', p.name)}${field('authUrl', 'Authentication URL', p.authUrl, 'url')}${field('tokenUrl', 'Access token URL', p.tokenUrl, 'url')}${field('jwksUrl', 'Public keyset URL', p.jwksUrl, 'url')}${input('deploymentIds', 'Deployment IDs (comma separated)', p.deploymentIds.join(', '))}${input('serviceOrigins', 'Trusted service origins (comma separated; issuer and URL origins are always trusted)', p.origins.join(', '))}<button>Save platform</button></form></details>`;
  const editConsumerForm = c => `<details><summary>Edit consumer ${e(c.name)} (${e(c.key)})</summary><p>The consumer key cannot be changed.</p><form method="post" action="/admin/consumers/${e(c.id)}">${field('name', 'Consumer display name', c.name)}${input('secret', 'New shared secret (blank keeps the current one)', '', 'password')}${input('serviceOrigins', 'Trusted outcome service origins (comma separated)', c.origins.join(', '))}<button>Save consumer</button></form></details>`;
  function adminPage(res) {
    page(res, 'Tool administration', `<p>Register a platform, then copy these tool endpoints into its external-tool configuration. Use this service only with test accounts.</p><section><h2>Tool endpoints</h2>${pretty(registration())}</section>
    ${launchPathsSection()}
    <section><h2>Dynamic registration</h2><p>Create a one-use link, paste it into Moodle’s Add LTI Advantage field, then confirm registration. Links expire after 10 minutes.</p><form method="post" action="/admin/registration-links">${field('origins','Trusted platform origins (comma separated)','','text')}${field('name','Tool name','LTI test harness')}${registrationControls()}<button>Create registration link</button></form></section>
    <section><h2>Register an LTI 1.3 platform</h2><form method="post" action="/admin/platforms">${field('name','Display name')}${field('issuer','Issuer (exact platform value)', '', 'url')}${field('clientId','Client ID')}${field('deploymentIds','Deployment IDs (comma separated)')}${field('authUrl','Authentication URL', '', 'url')}${field('tokenUrl','Access token URL', '', 'url')}${field('jwksUrl','Public keyset URL', '', 'url')}<label>Additional trusted service origins (comma separated)<input name="serviceOrigins" placeholder="https://services.example.org"></label><button>Register platform</button></form></section>
    <section><h2>Register an LTI 1.1 consumer</h2><form method="post" action="/admin/consumers">${field('name','Consumer display name')}${field('key','Consumer key')}${field('secret','Shared secret', '', 'password')}<label>Trusted outcome service origins (comma separated)<input name="serviceOrigins" placeholder="https://lms.example.org"></label><button>Register consumer</button></form></section>
    <section><h2>LTI 2.0 tool proxy registration</h2><p class="muted">Registration, launches and Tool Settings are supported. Create a registration, then paste its URL as the registration URL in Moodle's External tool registrations and click Register.</p><form method="post" action="/admin/lti2/registrations">${field('name','Tool name','LTI test harness')}${field('origins','Trusted Moodle origins (comma separated)','','text')}<label>Tool services (one per line; default ${e(DEFAULT_TOOL_SERVICES.join(', '))})<textarea name="toolServices"></textarea></label><button>Create registration</button></form>${pretty(d.lti2.map(redactRegistration).map(({ profile, toolProxy, ...r }) => r))}</section>
    <section><h2>Registrations</h2>${pretty(d.platforms.map(platformSummary))}${d.platforms.filter(p => p.dynamicRegistration).map(registrationReport).join('')}${d.platforms.filter(p => !p.deploymentIds.length).map(p => `<form method="post" action="/admin/platforms/${e(p.id)}/deployments"><p>Deployment required for ${e(p.name)} (${e(p.clientId)})</p>${field('deploymentIds','Deployment IDs (comma separated)')}<button>Save deployment IDs</button></form>`).join('')}${pretty(d.consumers.map(({ secret, ...p }) => p))}${d.platforms.map(editPlatformForm).join('')}${d.consumers.map(editConsumerForm).join('')}</section>
    ${platformSide.adminSection()}
    ${runsSection()}
    <section><h2>Recorded launches</h2><ul>${[...d.launches].reverse().map(l => `<li><a href="/session/${e(l.id)}">${e(l.createdAt)} · ${e(l.version)} · ${e(l.messageType)}${l.launch?.name ? ` · ${e(l.launch.name)}` : ''}${l.launch?.query ? ` · ?${e(l.launch.query)}` : ''}${l.run ? ` · ${e(l.run)} / ${e(scenarioOf(l) || 'no scenario')}` : ''}</a></li>`).join('') || '<li>No launches yet</li>'}</ul></section>
    ${refusalSections()}`);
  }
  const traceLine = step => `<li><code>${e(step.type)}</code> ${e(step.direction)} ${e(step.url)}${step.status ? ` · HTTP ${e(step.status)}` : ''}${step.error ? ` · <strong>${e(step.error)}</strong>` : ''}</li>`;
  const traceList = (trace = []) => trace.length ? `<ol>${trace.map(traceLine).join('')}</ol>${pretty(trace)}` : '<p>No requests recorded.</p>';
  const traceSection = trace => `<details${trace?.some(step => step.error) ? ' open' : ''}><summary>Login, keyset and token requests</summary>${traceList(trace)}</details>`;
  const refusalSections = () => `<section><h2>Refused launches</h2>${[...d.refusals].reverse().map(r => `<details><summary>${e(r.at)} · ${e(r.stage)}${r.version ? ` · ${e(r.version)}` : ''} · ${e(r.reason.length > 120 ? `${r.reason.slice(0, 120)}…` : r.reason)}</summary>${pretty({ ...r, trace: undefined })}${traceList(r.trace)}</details>`).join('') || '<p>No refused launches</p>'}</section><section><h2>Keyset requests received</h2>${d.keysetRequests.length ? `<details><summary>${d.keysetRequests.length} request(s) for this tool's public keyset</summary>${pretty([...d.keysetRequests].reverse())}</details>` : '<p>No requests yet</p>'}</section>`;
  function serviceForms(l, actionForm) {
    const itemURL = `<label>Line item URL (optional override)<input name="lineitemUrl" value="${e(l.lineitemUrl || l.claims[AGS + 'endpoint']?.lineitem || '')}"></label>`;
    return `<section><h2>Platform services</h2>${actionForm('lineitems', filterFields + scopeField, 'Read line items')}${actionForm('create-lineitem', field('label', 'New line item label', 'Harness grade') + '<label>Resource id (blank leaves it out)<input name="resourceId" value="harness-quiz"></label><label>Tag (blank leaves it out)<input name="tag" value="harness"></label>' + scopeField, 'Create line item')}${actionForm('lineitem', itemURL + scopeField, 'Read one line item')}${actionForm('update-lineitem', itemURL + updateFields + scopeField, 'Update line item')}${actionForm('delete-lineitem', itemURL + scopeField, 'Delete line item')}${actionForm('members', membersFields, 'Read roster')}${actionForm('results', itemURL + scopeField, 'Read results')}${actionForm('score', field('scoreGiven', 'Score value (ignored for null/omit)', '80', 'number') + field('scoreMaximum', 'Score maximum', '100', 'number') + select('scoreMode', 'Score mode (null/omit clear the grade)', ['value', 'null', 'omit'], 'value') + select('activityProgress', 'Activity progress', ACTIVITY_PROGRESS, 'Completed') + select('gradingProgress', 'Grading progress', GRADING_PROGRESS, 'FullyGraded') + itemURL + optional('userId', 'User id (blank uses the launched user)') + scopeField + '<label>Timestamp (optional ISO 8601, for stale-update tests)<input name="timestamp" placeholder="2026-10-28T00:00:00.000Z"></label>', 'Send score')}<p>Services require the relevant platform permissions. The exact advertised URL is used; redirects fail the request.</p></section>`;
  }
  function sessionPage(res, l, result = '') {
    const actionForm = (action, fields, label) => `<form method="post" action="/session/${e(l.id)}/actions"><input type="hidden" name="action" value="${e(action)}">${fields}<button>${e(label)}</button></form>`;
    let controls = '';
    if (['LtiDeepLinkingRequest', SELECTION_REQUEST].includes(l.messageType)) {
      controls += `<section><h2>Select test content</h2>${deepLinkingControls(actionForm, acceptedTypes(l))}</section>`;
      // A selection launched from a course has no activity, but may still advertise services.
      if (l.version === '1.3' && (l.claims[AGS + 'endpoint'] || l.claims[NRPS + 'namesroleservice'])) controls += serviceForms(l, actionForm);
    }
    else if (l.messageType === 'LtiSubmissionReviewRequest') {
      const user = l.claims[LTI + 'for_user'].user_id;
      const resource = l.claims[LTI + 'resource_link']?.id;
      const submissions = d.launches.filter(other => other.platformId === l.platformId && other.claims[LTI + 'deployment_id'] === l.claims[LTI + 'deployment_id'] && other.claims.sub === user && other.messageType === 'LtiResourceLinkRequest' && (resource ? other.claims[LTI + 'resource_link']?.id === resource : other.claims[AGS + 'endpoint']?.lineitem === l.claims[AGS + 'endpoint'].lineitem)).flatMap(other => other.actions.filter(a => a.action === 'answer').map(a => ({ launch: other.id, ...a })));
      controls += `<section><h2>Submission review</h2><p>Reviewing learner ${e(user)}. Reviewer: ${e(l.claims.sub)}.</p>${submissions.length ? pretty(submissions) : '<p>No locally recorded submissions for this learner and resource.</p>'}<p>This view is read-only.</p></section>`;
    } else {
      const content = l.claims[LTI + 'custom']?.harness_content || l.claims.custom_harness_content || 'quiz';
      if (content === 'echo') controls += '<section><h2>Claims explorer</h2><p>This resource displays verified platform claims below.</p></section>';
      else controls += `<section><h2>Interactive test content</h2><p>What is 2 + 2?</p>${actionForm('answer', '<label>Your answer<input type="number" name="answer" required></label>', 'Check answer')}<p>Checking the answer records a local result. Send a score separately below.</p></section>`;
      if (l.version === '1.3') controls += serviceForms(l, actionForm);
      if (['1.3', '2.0'].includes(l.version)) controls += `<section><h2>Tool Settings</h2>${actionForm('settings-get', select('level', 'Level', ['system', 'context', 'link'], 'system') + select('format', 'Format', ['simple', 'full'], 'simple') + '<label>Settings URL (optional override)<input name="settingsUrl"></label>', 'Read settings')}${actionForm('settings-put', select('level', 'Level', ['system', 'context', 'link'], 'system') + select('format', 'Format', ['simple', 'full'], 'simple') + '<label>Settings (key=value per line, or a JSON object)<textarea name="settings"></textarea></label><label>Settings URL (optional override)<input name="settingsUrl"></label>', 'Write settings')}<p>${l.version === '2.0' ? 'Signed with the tool proxy shared secret. The proxy must have requested the settings services.' : 'Uses a bearer token with the toolsetting scope.'} The URL comes from the launch (system_setting_url, context_setting_url, link_setting_url) unless overridden.</p></section>`;
      if (l.version === '1.1') controls += `<section><h2>Memberships</h2>${actionForm('members', membersFields, 'Read roster')}<p>Signed with the consumer secret. The URL comes from the launch (custom_context_memberships_url, custom_link_memberships_url) unless overridden.</p></section>`;
      if (l.version === '1.1') controls += `<section><h2>Basic Outcomes</h2>${actionForm('outcome', field('scoreGiven','Score (0–100)', '80', 'number'), 'Send outcome grade')}</section><section><h2>Service message</h2><p>Sends a signed POX message of any type, for example to reach a platform message-handler plugin, and reports whether the response is clean.</p>${actionForm('pox-message', field('messageType', 'Message type (XML element name)', 'fixture_message'), 'Send service message')}</section>`;
    }
    page(res, 'Launch inspector', `<p>Protocol ${e(l.version)} · ${e(l.messageType)}</p>${launchContext(l)}${l.launch ? `<p>Launch URL: <code>${e(l.launch.url)}</code></p>` : ''}${l.warnings?.length ? `<section role="alert"><h2>Protocol warnings</h2>${pretty(l.warnings)}</section>` : ''}${result ? `<section role="status"><h2>Action result</h2>${result}</section>` : ''}${controls}<section><h2>Run and scenario</h2><p>Scenario used for comparison: <strong>${e(scenarioOf(l) || 'none')}</strong></p><form method="post" action="/session/${e(l.id)}/label"><label>Run<input name="run" value="${e(l.run || '')}"></label><label>Scenario (blank uses the custom parameter harness_scenario)<input name="scenario" value="${e(l.scenario || '')}"></label><button>Save labels</button></form></section><details open><summary>Verified launch claims</summary>${pretty(l.claims)}</details><details><summary>Action history</summary>${pretty(l.actions)}</details>${traceSection(l.trace)}<p class="muted">Session links grant access to this test launch. They expire when records are deleted or evicted by retention limits.</p>`);
  }
  function tokenRequest(l, p, scopes) {
    const assertion = jwtSign({ iss: p.clientId, sub: p.clientId, aud: p.tokenUrl, iat: now(), exp: now() + 60, jti: randomUUID() }, d.privateKey, d.kid);
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion, scope: scopes.join(' ') });
    const init = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() };
    const details = { scope: scopes.join(' '), clientId: p.clientId, audience: p.tokenUrl, keyId: d.kid };
    const check = r => {
      try { const { scope } = tokenResponse(r); return scope === undefined ? {} : { grantedScope: scope }; }
      catch (err) { return { error: err.message }; }
    };
    return traced(l.trace ??= [], 'token-request', p.tokenUrl, init, p.origins, details, check).finally(() => store.save());
  }
  const fromPlatform = (condition, message, status) => { if (!condition) throw Object.assign(new Error(message), { status, upstream: true }); };
  function tokenResponse(response) {
    fromPlatform(response.status >= 200 && response.status < 300, `Upstream HTTP ${response.status}: ${response.body.slice(0, 500)}`, 502);
    let r; try { r = JSON.parse(response.body); } catch { fromPlatform(false, 'Upstream returned invalid JSON', 502); }
    fromPlatform(typeof r.access_token === 'string' && r.token_type?.toLowerCase() === 'bearer', 'Invalid platform token response', 502);
    return r;
  }
  async function accessToken(l, p, scopes) {
    const r = tokenResponse(await tokenRequest(l, p, scopes));
    if (r.scope) fromPlatform(scopes.every(s => r.scope.split(' ').includes(s)), 'Platform did not grant requested scope', 403);
    return r.access_token;
  }
  const parsed = r => { let data; try { data = JSON.parse(r.body); } catch { data = r.body; } return { status: r.status, headers: r.headers, body: data }; };
  const ok = r => r.status >= 200 && r.status < 300;
  // One AGS service call. With an overridden scope, a token refusal is the platform's result, not a harness error.
  async function agsCall(p, { launch, method, url, type, payload, scopes, override }) {
    let access; let tokenScope; let response;
    if (override) {
      const token = await tokenRequest(launch, p, override);
      if (!ok(token)) response = { stage: 'token', ...parsed(token) };
      else ({ access_token: access, scope: tokenScope } = tokenResponse(token));
    } else access = await accessToken(launch, p, scopes);
    const sent = { method, url, scope: (override || scopes).join(' '), ...(tokenScope === undefined ? {} : { tokenScope }), body: payload };
    response ??= parsed(await request(url, { method, headers: { Authorization: `Bearer ${access}`, Accept: type, ...(payload ? { 'Content-Type': type } : {}) }, ...(payload ? { body: JSON.stringify(payload) } : {}) }, p.origins));
    return { request: sent, response, success: response.stage !== 'token' && ok(response) };
  }
  // Tool Settings client. LTI 2.0 launches sign with the tool proxy secret; LTI 1.3 launches use a
  // bearer token with the toolsetting scope (this is also the path for tools without a tool proxy).
  async function settingsAction(l, input) {
    insist(['1.3', '2.0'].includes(l.version) && l.messageType !== 'LtiSubmissionReviewRequest', 'Tool Settings needs an LTI 1.3 or 2.0 resource launch');
    const level = input.level || 'system';
    const url = settingsUrl(l.claims, level, input.settingsUrl);
    const put = input.action === 'settings-put';
    const simple = input.format !== 'full';
    const mediaType = simple ? SETTINGS_SIMPLE_TYPE : SETTINGS_TYPE;
    let body;
    if (put) {
      const settings = parseSettings(input.settings);
      body = JSON.stringify(simple ? settings : { '@context': 'http://purl.imsglobal.org/ctx/lti/v2/ToolSettings', '@graph': [{ '@type': { system: 'ToolProxy', context: 'ToolProxyBinding', link: 'LtiLink' }[level], '@id': url, custom: settings }] });
    }
    const method = put ? 'PUT' : 'GET';
    let authorization; let origins;
    if (l.version === '2.0') {
      const r = d.lti2.find(r => r.id === l.registrationId); insist(r?.sharedSecret, 'Tool proxy was removed');
      origins = r.origins; insist(origins.includes(webURL(url).origin), 'Service origin is not trusted');
      authorization = oauthHeader(method, url, r.sharedSecret, r.guid, body ?? '');
    } else {
      const p = d.platforms.find(p => p.id === l.platformId); insist(p, 'Platform was removed');
      origins = p.origins; insist(origins.includes(webURL(url).origin), 'Service origin is not registered');
      authorization = `Bearer ${await accessToken(l, p, [SETTINGS_SCOPE])}`;
    }
    const r = await request(url, { method, headers: { Authorization: authorization, ...(put ? { 'Content-Type': mediaType } : { Accept: mediaType }) }, ...(put ? { body } : {}) }, origins);
    let response; try { response = JSON.parse(r.body); } catch { response = r.body; }
    const result = { status: r.status, contentType: r.headers['content-type'] ?? null, response, url, level, method, success: r.status >= 200 && r.status < 300, request: { method, url, [put ? 'contentType' : 'accept']: mediaType, ...(put ? { body } : {}) } };
    record(l, { action: input.action, result }); return result;
  }
  // Memberships client. LTI 1.3 launches use a bearer token; LTI 1.1 launches sign with the consumer secret.
  async function membersAction(l, input) {
    insist(['1.1', '1.3'].includes(l.version), 'Memberships needs an LTI 1.1 or 1.3 launch');
    const oauth = l.version === '1.1';
    const owner = oauth ? d.consumers.find(c => c.id === l.consumerId) : d.platforms.find(p => p.id === l.platformId);
    insist(owner, oauth ? 'Consumer was removed' : 'Platform was removed');
    const { pageUrl, accept, advertisedUrl, ...target } = membersRequest(l, input);
    let url = target.url;
    insist(owner.origins.includes(webURL(url).origin), 'Service origin is not registered');
    if (pageUrl) {
      insist(owner.origins.includes(webURL(pageUrl).origin), 'Page origin is not registered');
      url = pageUrl;
    }
    const scope = oauth ? undefined : SCOPE.members;
    const authorization = oauth ? oauthHeader('GET', url, owner.secret, owner.key, '') : `Bearer ${await accessToken(l, owner, [scope])}`;
    const r = await request(url, { method: 'GET', headers: { Authorization: authorization, Accept: accept } }, owner.origins);
    let response; try { response = JSON.parse(r.body); } catch { response = r.body; }
    const result = { request: { method: 'GET', url, scope, accept, advertisedUrl }, response: { status: r.status, headers: r.headers, body: response }, success: r.status >= 200 && r.status < 300 };
    record(l, { action: 'members', result }); return result;
  }
  // A call that fails outright is still part of the history, so two runs cannot match by both losing it.
  function action(l, input) {
    return sent.run([], async () => {
      try { return await perform(l, input); }
      catch (err) {
        if (err.upstream) {
          const cause = err.cause?.code || (err.name === 'TimeoutError' ? 'timeout' : undefined);
          record(l, { action: input.action, error: scrub({ status: err.status ?? null, message: `${err.message}${cause ? ` (${cause})` : ''}` }) });
        }
        throw err;
      }
    });
  }
  async function perform(l, input) {
    const action = input.action;
    insist(l.messageType !== SELECTION_REQUEST || action === 'deep-link', 'Choose content first; a content selection launch has no other actions');
    insist(l.messageType !== 'LtiSubmissionReviewRequest' || ['members', 'lineitems', 'lineitem', 'results'].includes(action), 'Submission review is read-only in this harness', 403);
    if (action === 'answer') {
      insist(l.messageType !== 'LtiDeepLinkingRequest', 'Choose content before answering');
      insist(input.answer !== undefined && String(input.answer).trim() !== '', 'Answer required');
      const result = { correct: Number(input.answer) === 4, score: Number(input.answer) === 4 ? 100 : 0 };
      record(l, { action, result }); return result;
    }
    if (action === 'deep-link') {
      if (l.version === '1.1' && l.messageType === SELECTION_REQUEST) {
        const shape = selectionShape(input, l.claims, launchURL);
        insist(shape || ['echo', 'quiz'].includes(input.content || 'echo'), 'Unknown content');
        const title = String(input.title || 'Harness activity').slice(0, 200);
        const consumer = d.consumers.find(c => c.id === l.consumerId);
        insist(consumer, 'Consumer was removed');
        const result = selectionResponse({ request: l.claims, consumer, title, content: input.content || 'echo', launchURL, shape, ignoreAcceptTypes: ignoresAcceptTypes(input) });
        // The signed fields go to the browser or API caller only; history keeps what was selected.
        record(l, { action, result: { url: result.url, contentItems: result.contentItems, ...shape?.fields } }); return result;
      }
      insist(l.version === '1.3' && l.messageType === 'LtiDeepLinkingRequest', 'Not a Deep Linking launch');
      const p = d.platforms.find(p => p.id === l.platformId);
      insist(p, 'Platform was removed');
      const settings = l.claims[DL + 'deep_linking_settings'];
      const claims = { iss: p.clientId, aud: p.issuer, iat: now(), exp: now() + 300, nonce: randomUUID(), [LTI + 'deployment_id']: l.claims[LTI + 'deployment_id'], [LTI + 'message_type']: 'LtiDeepLinkingResponse', [LTI + 'version']: '1.3.0', ...deepLinkingClaims(input, settings, launchURL) };
      if (settings.data !== undefined) claims[DL + 'data'] = settings.data;
      const target = webURL(settings.deep_link_return_url);
      insist(p.origins.includes(target.origin), 'Deep Linking return origin is not registered');
      const result = { url: settings.deep_link_return_url, JWT: jwtSign(claims, d.privateKey, d.kid), claims };
      record(l, { action, result: { claims, url: result.url } }); return result;
    }
    if (action === 'outcome') {
      insist(l.version === '1.1', 'Basic Outcomes requires LTI 1.1');
      const consumer = d.consumers.find(c => c.id === l.consumerId);
      insist(consumer, 'Consumer was removed');
      const score = Number(input.scoreGiven);
      insist(input.scoreGiven !== undefined && String(input.scoreGiven).trim() && Number.isFinite(score) && score >= 0 && score <= 100, 'Score must be between 0 and 100');
      const url = l.claims.lis_outcome_service_url;
      insist(url && l.claims.lis_result_sourcedid, 'Launch has no outcome service');
      const xml = poxEnvelope(`<replaceResultRequest><resultRecord><sourcedGUID><sourcedId>${e(l.claims.lis_result_sourcedid)}</sourcedId></sourcedGUID><result><resultScore><language>en</language><textString>${score / 100}</textString></resultScore></result></resultRecord></replaceResultRequest>`);
      const r = await request(url, { method: 'POST', headers: { Authorization: oauthHeader('POST', url, consumer.secret, consumer.key, xml), 'Content-Type': 'application/xml' }, body: xml }, consumer.origins);
      const result = { ...r, success: r.status >= 200 && r.status < 300 && /<(?:\w+:)?imsx_codeMajor\b[^>]*>\s*success\s*<\//.test(r.body), request: { method: 'POST', url, body: xml } };
      record(l, { action, url, result }); return result;
    }
    if (action === 'pox-message') {
      // Sends an arbitrary signed POX message, for example to reach a platform's message-handler plugins.
      insist(l.version === '1.1', 'POX messages require LTI 1.1');
      const consumer = d.consumers.find(c => c.id === l.consumerId);
      insist(consumer, 'Consumer was removed');
      const messageType = String(input.messageType ?? '');
      insist(/^[A-Za-z_][\w.-]{0,99}$/.test(messageType) && !/^xml/i.test(messageType), 'messageType must be an XML element name');
      const messageBody = input.messageBody === undefined ? '' : String(input.messageBody);
      insist(messageBody.length <= 10000 && !/<\?|<!/.test(messageBody), 'messageBody must be plain element content of at most 10000 characters');
      const url = input.serviceUrl || l.claims.lis_outcome_service_url;
      insist(url, 'Launch has no service URL; supply serviceUrl');
      const xml = poxEnvelope(`<${messageType}>${messageBody}</${messageType}>`);
      const r = await request(url, { method: 'POST', headers: { Authorization: oauthHeader('POST', url, consumer.secret, consumer.key, xml), 'Content-Type': 'application/xml' }, body: xml }, consumer.origins);
      const problems = responseProblems(r.body);
      const tag = name => r.body.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>\\s*([^<]*?)\\s*</`))?.[1] ?? null;
      const result = { ...r, messageType, success: r.status >= 200 && r.status < 300, clean: problems.length === 0, problems, codeMajor: tag('imsx_codeMajor'), description: tag('imsx_description'), request: { method: 'POST', url, body: xml } };
      record(l, { action, url, result }); return result;
    }
    if (action === 'settings-get' || action === 'settings-put') return settingsAction(l, input);
    if (action === 'members') return membersAction(l, input);
    return agsAction(l, input);
  }
  // Assignment and Grade Services. Advertised and stored URLs are used verbatim, including legacy paths.
  async function agsAction(l, input) {
    const action = input.action;
    insist(l.version === '1.3', 'This action requires LTI 1.3');
    const p = d.platforms.find(p => p.id === l.platformId);
    insist(p, 'Platform was removed');
    const ags = l.claims[AGS + 'endpoint'] || {};
    const read = ags.scope?.includes(SCOPE.readonly) ? SCOPE.readonly : SCOPE.lineitem;
    const lineitem = input.lineitemUrl || l.lineitemUrl || ags.lineitem;
    const needLineitem = () => insist(lineitem, 'No line item URL; create one or supply lineitemUrl');
    let url, scope, method = 'GET', type = LINEITEM_TYPE, payload, update;
    if (action === 'lineitems') { url = ags.lineitems; scope = read; type = 'application/vnd.ims.lis.v2.lineitemcontainer+json'; if (url) url = filteredURL(url, input); }
    else if (action === 'create-lineitem') {
      url = ags.lineitems; scope = SCOPE.lineitem; method = 'POST';
      payload = { scoreMaximum: 100, label: String(input.label || 'Harness grade').slice(0, 200), ...newLineitemIds(input), submissionReview: { url: launchURL, label: 'Review harness submission' } };
      if (Object.hasOwn(input, 'resourceLinkId')) {
        insist(input.resourceLinkId === null || (typeof input.resourceLinkId === 'string' && input.resourceLinkId.length > 0), 'resourceLinkId must be a non-empty string or null');
        if (input.resourceLinkId !== null) payload.resourceLinkId = input.resourceLinkId;
      } else if (l.claims[LTI + 'resource_link']?.id) payload.resourceLinkId = l.claims[LTI + 'resource_link'].id;
    } else if (['lineitem', 'update-lineitem', 'delete-lineitem'].includes(action)) {
      needLineitem(); url = lineitem;
      if (action === 'lineitem') scope = read;
      else { scope = SCOPE.lineitem; method = action === 'update-lineitem' ? 'PUT' : 'DELETE'; }
      if (action === 'update-lineitem') update = lineitemChanges(input);
    } else if (['score', 'results'].includes(action)) {
      needLineitem();
      if (action === 'score') {
        const userId = input.userId === undefined || input.userId === null || input.userId === '' ? l.claims.sub : input.userId;
        insist(userId === undefined || typeof userId === 'string', 'userId must be a string');
        scope = SCOPE.score; method = 'POST'; type = 'application/vnd.ims.lis.v1.score+json';
        payload = scorePayload(input, userId);
      } else { scope = SCOPE.result; type = 'application/vnd.ims.lis.v2.resultcontainer+json'; }
      const u = webURL(lineitem); u.pathname = u.pathname.replace(/\/$/, '') + (action === 'score' ? '/scores' : '/results'); url = u.href;
    } else insist(false, 'Unknown action');
    insist(url, 'Service was not advertised in this launch');
    // An overridden scope is a deliberate test, so the advertised list does not apply to it.
    const override = scopeOverride(input);
    const advertised = name => Array.isArray(ags.scope) && ags.scope.includes(name);
    insist(override || advertised(scope), 'Required AGS scope not advertised', 403);
    insist(p.origins.includes(webURL(url).origin), 'Service origin is not registered');
    if (input.pageUrl) {
      insist(['lineitems', 'results'].includes(action), 'pageUrl is only supported for read actions');
      insist(p.origins.includes(webURL(input.pageUrl).origin), 'Page origin is not registered');
      url = input.pageUrl;
    }
    const call = { launch: l, method, url, type, payload, scopes: [scope], override };
    let result;
    if (update) {
      insist(advertised(read), 'Required AGS scope not advertised', 403);
      result = await updateLineitem(p, call, { ...call, method: 'GET', scopes: [read], override: undefined }, update);
    } else result = await agsCall(p, call);
    // Recorded first, so a refused line item URL does not remove the platform's answer from the history.
    record(l, { action, result });
    if (action === 'create-lineitem' && result.success && result.response.body?.id) {
      insist(p.origins.includes(webURL(result.response.body.id).origin), 'Returned line item origin is not registered'); l.lineitemUrl = result.response.body.id; store.save();
    }
    return result;
  }
  // AGS replaces the whole line item on PUT: read it, change only what was asked, then read it back.
  async function updateLineitem(p, put, get, { changes, omit }) {
    const before = await agsCall(p, get);
    const item = before.response.body;
    if (!before.success || !item || typeof item !== 'object' || Array.isArray(item)) return { stage: 'before', before, success: false };
    const payload = { ...item, ...changes };
    for (const name of omit) delete payload[name];
    const sent = await agsCall(p, { ...put, payload });
    const after = await agsCall(p, get);
    const result = { before, request: sent.request, response: sent.response, after };
    if (omit.length) return { ...result, observation: omissionObservation(omit, item, after.success ? after.response.body : undefined) };
    return { ...result, success: sent.success };
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; form-action http: https:; frame-ancestors http: https:; base-uri 'none'");
    try {
      const url = new URL(req.url, base); const path = url.pathname;
      // Sample content for the image and file items of Deep Linking.
      if (req.method === 'GET' && path === '/content/sample.png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' });
        return res.end(SAMPLE_PNG);
      }
      if (req.method === 'GET' && path === '/content/sample.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        return res.end('LTI test harness sample file.\n');
      }
      if (req.method === 'GET' && path === '/deep-linking.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        return res.end(OVERRIDE_SCRIPT);
      }
      if (req.method === 'GET' && path === '/registration-close.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        return res.end("document.getElementById('registration-close')?.addEventListener('click', () => { (window.opener || window.parent).postMessage({subject:'org.imsglobal.lti.close'}, '*'); });");
      }
      const registrationPath = path.match(/^\/lti\/register\/([^/]+)$/);
      if (registrationPath) {
        const id = registrationPath[1];
        if (req.method === 'GET') {
          const info = dynamic.initiate(id, url.searchParams);
          return page(res, 'Confirm dynamic registration', `<section><p>Register <strong>${e(info.name)}</strong> with ${e(info.discovery)}?</p><p>Approved origins: ${e(info.origins.join(', '))}. This creates a client in the selected test LMS and saves its platform details here. If you chose to update an existing tool in the LMS, the saved platform with the same issuer and client ID is updated instead. Activate it separately in Moodle.</p><details><summary>Requested tool configuration</summary>${pretty(info.metadata)}</details><form method="post" action="/lti/register/${e(id)}"><button>Register tool</button></form></section>`);
        }
        if (req.method === 'POST') {
          checkOrigin(req);
          const result = await dynamic.complete(id);
          return page(res, 'Dynamic registration complete', `<section role="status"><p>Client ${e(result.platform.clientId)} ${result.updated ? 'updated' : 'saved'}. ${result.platform.deploymentIds.length ? 'Deployment saved.' : 'Deployment ID not supplied: add it through harness administration before launching.'} Review and activate the tool in Moodle.</p><button id="registration-close">Return to platform</button><script src="/registration-close.js"></script></section>${registrationReport(result.platform)}${pretty(platformSummary(result.platform))}`);
        }
      }
      const lti2Path = path.match(/^\/lti2\/register\/([^/]+)$/);
      if (lti2Path && req.method === 'POST') {
        const result = await lti2.register(lti2Path[1], await body(req), base + req.url);
        res.writeHead(303, { Location: result.redirect }); return res.end();
      }
      if (req.method === 'GET' && path === '/health') return json(res, 200, { status: 'ok', version: '0.1.0' });
      if (req.method === 'GET' && path === '/.well-known/jwks.json') {
        json(res, 200, { keys: [publicJwk(d.privateKey, d.kid)] });
        d.keysetRequests.push(entry('keyset-request', { direction: 'received', method: 'GET', url: base + req.url, userAgent: req.headers['user-agent'] ?? null, status: 200, headers: res.getHeaders() }, held()));
        return store.save();
      }
      if (req.method === 'GET' && path === '/registration') return json(res, 200, registration());
      if (req.method === 'GET' && path === '/') return page(res, 'LTI test harness', '<p>A standalone tool for verifying LTI launches, content selection, rosters and grade passback.</p><section><h2>Get started</h2><p><a href="/admin">Configure platforms and inspect launches</a> (user: admin, password: HARNESS_TOKEN)</p><p><a href="/registration">Tool registration endpoints (JSON)</a></p></section><p>Supports LTI 1.1 and 1.3, and can act as an LTI 1.3 platform to launch a tool under test (platform mode). Intended for isolated development and testing with synthetic users.</p>');
      if (await platformSide.handle(req, res, url, path)) return;
      if (path.startsWith('/api') || path.startsWith('/admin')) {
        authorize(req, res); if (req.method !== 'GET') checkOrigin(req);
        if (req.method === 'GET' && path === '/admin') return adminPage(res);
        if (req.method === 'GET' && path === '/api/launch-paths') return json(res, 200, launchPathsView());
        if (req.method === 'PUT' && path === '/api/launch-paths') return json(res, 200, setLaunchPaths(await body(req)));
        if (req.method === 'POST' && path === '/admin/launch-paths') { setLaunchPaths(await body(req)); res.writeHead(303, { Location: '/admin' }); return res.end(); }
        if (req.method === 'GET' && path === '/api/run') return json(res, 200, { run: d.run ?? null });
        if (req.method === 'PUT' && path === '/api/run') return json(res, 200, setRun(await body(req)));
        if (req.method === 'POST' && path === '/admin/run') { setRun(await body(req)); res.writeHead(303, { Location: '/admin' }); return res.end(); }
        if (req.method === 'GET' && path === '/api/runs') return json(res, 200, listRuns(d));
        if (req.method === 'POST' && ['/api/runs/compare', '/admin/runs/compare'].includes(path)) {
          const result = compare(await body(req, 16 * 1024 * 1024));
          if (path.startsWith('/api')) return json(res, 200, result);
          return page(res, 'Run comparison', `<section role="status"><h2>${result.equal ? 'Equal' : `${result.differences.length} difference(s)`}</h2><p>${result.scenarios.length} scenario(s), ${result.ignored} ignored.</p>${result.equal ? '' : `<pre>${e(result.differences.map(formatDifference).join('\n'))}</pre>`}<a href="/admin">Back to administration</a></section>`);
        }
        const runPath = path.match(/^\/(api|admin)\/runs\/([^/]+)$/);
        if (req.method === 'GET' && runPath) {
          let name; try { name = decodeURIComponent(runPath[2]); } catch { insist(false, 'Run not found', 404); }
          if (runPath[1] === 'admin') res.setHeader('Content-Disposition', `attachment; filename="run-${name.replace(/[^\w.-]+/g, '-')}.json"`);
          return json(res, 200, exportRun(d, name, base));
        }
        const labelPath = path.match(/^\/api\/launches\/([^/]+)\/label$/);
        if (req.method === 'PUT' && labelPath) {
          const l = d.launches.find(l => l.id === labelPath[1]); insist(l, 'Launch not found', 404);
          return json(res, 200, setLabel(l, await body(req)));
        }
        if (req.method === 'POST' && ['/api/registration-links', '/admin/registration-links'].includes(path)) {
          let input = await body(req);
          if (path.startsWith('/admin')) input = registrationForm(input);
          if (typeof input.origins === 'string') input.origins = input.origins.split(',').map(s => s.trim()).filter(Boolean);
          const link = dynamic.issue(input);
          if (path.startsWith('/api')) return json(res, 201, link);
          return page(res, 'Registration link ready', `<section role="status"><p>Copy this URL into Moodle’s Tool URL field and click Add LTI Advantage. It expires at ${e(link.expiresAt)} and can be used once.</p><p><code>${e(link.url)}</code></p><a href="/admin">Back to administration</a></section>`);
        }
        const deploymentPath = path.match(/^\/(api|admin)\/platforms\/([^/]+)\/deployments$/);
        if (req.method === 'POST' && deploymentPath) {
          const p = d.platforms.find(p => p.id === deploymentPath[2]); insist(p, 'Platform not found', 404);
          const input = await body(req);
          const ids = Array.isArray(input.deploymentIds) ? input.deploymentIds : String(input.deploymentIds || '').split(',').map(s => s.trim()).filter(Boolean);
          insist(ids.length > 0 && ids.every(id => typeof id === 'string' && id.length > 0), 'At least one deployment ID is required');
          p.deploymentIds = [...new Set(ids)];
          if (p.dynamicRegistration) p.dynamicRegistration.deploymentPending = false;
          store.save();
          if (deploymentPath[1] === 'api') return json(res, 200, p);
          res.writeHead(303, { Location: '/admin' }); return res.end();
        }
        const updatePath = path.match(/^\/(api|admin)\/(platforms|consumers)\/([^/]+)$/);
        if (req.method === 'POST' && updatePath) {
          const [, side, kind, id] = updatePath;
          const saved = (kind === 'platforms' ? updatePlatform : updateConsumer)(id, await body(req));
          if (side === 'api') return json(res, 200, kind === 'platforms' ? saved : { ...saved, secret: '[redacted]' });
          res.writeHead(303, { Location: '/admin' }); return res.end();
        }
        if (['/api/lti2/registrations', '/admin/lti2/registrations'].includes(path) && req.method === 'POST') {
          const r = lti2.create(await body(req));
          if (path.startsWith('/api')) return json(res, 201, redactRegistration(r));
          res.writeHead(303, { Location: '/admin' }); return res.end();
        }
        if (req.method === 'GET' && path === '/api/lti2/registrations') return json(res, 200, lti2.list().map(redactRegistration));
        const lti2Api = path.match(/^\/api\/lti2\/registrations\/([^/]+)$/);
        if (lti2Api && req.method === 'GET') return json(res, 200, redactRegistration(lti2.find(lti2Api[1])));
        if (lti2Api && req.method === 'DELETE') { lti2.remove(lti2Api[1]); return json(res, 200, { deleted: true }); }
        if (req.method === 'GET' && path === '/api/platforms') return json(res, 200, d.platforms);
        if (req.method === 'GET' && path === '/api/consumers') return json(res, 200, d.consumers.map(({ secret, ...c }) => c));
        if (req.method === 'GET' && path === '/api/launches') return json(res, 200, d.launches);
        if (req.method === 'GET' && path === '/api/refused-launches') return json(res, 200, d.refusals);
        if (req.method === 'GET' && path === '/api/keyset-requests') return json(res, 200, d.keysetRequests);
        if (req.method === 'POST' && ['/api/platforms', '/admin/platforms'].includes(path)) {
          const p = platformData(await body(req)); d.platforms.push(p); store.save();
          if (path.startsWith('/api')) return json(res, 201, p);
          res.writeHead(303, { Location: '/admin' }); return res.end();
        }
        if (req.method === 'POST' && ['/api/consumers', '/admin/consumers'].includes(path)) {
          const input = await body(req);
          for (const key of ['name', 'key', 'secret']) insist(typeof input[key] === 'string' && input[key].length, `Missing ${key}`);
          insist(!d.consumers.some(c => c.key === input.key), 'Consumer key already registered', 409);
          const origins = (Array.isArray(input.serviceOrigins) ? input.serviceOrigins : String(input.serviceOrigins || '').split(',').filter(Boolean)).map(s => webURL(s.trim()).origin);
          const consumer = { id: randomUUID(), name: input.name, key: input.key, secret: input.secret, origins };
          d.consumers.push(consumer); store.save();
          if (path.startsWith('/api')) return json(res, 201, { ...consumer, secret: '[redacted]' });
          res.writeHead(303, { Location: '/admin' }); return res.end();
        }
        if (path === '/api/launches' && req.method === 'DELETE') { d.launches = []; d.refusals = []; d.keysetRequests = []; store.save(); return json(res, 200, { deleted: true }); }
        const match = path.match(/^\/api\/launches\/([^/]+)(\/actions)?$/);
        if (match) {
          const l = d.launches.find(l => l.id === match[1]); insist(l, 'Launch not found', 404);
          if (req.method === 'GET' && !match[2]) return json(res, 200, l);
          if (req.method === 'POST' && match[2]) return json(res, 200, await action(l, await body(req)));
        }
        insist(false, 'API route not found', 404);
      }
      if (path === '/lti/login' && ['GET', 'POST'].includes(req.method)) {
        const trace = []; const context = {};
        try {
          const input = req.method === 'POST' ? await body(req) : Object.fromEntries(url.searchParams);
          trace.push(entry('login-request', { direction: 'received', method: req.method, url: base + path, parameters: pick(input, LOGIN_PARAMETERS) }, held()));
          const candidates = d.platforms.filter(p => p.issuer === input.iss && (!input.client_id || p.clientId === input.client_id));
          insist(candidates.length === 1, 'Unknown or ambiguous issuer/client; register the platform first');
          const p = candidates[0]; context.platformId = p.id; insist(typeof input.login_hint === 'string' && input.login_hint.length, 'Missing login_hint');
          const target = input.target_link_uri || launchURL;
          const redirect = redirectFor(target, base, d.launchPaths);
          const state = randomUUID(); const nonce = randomUUID();
          store.save(); // Expire abandoned logins before applying the pending-request cap.
          insist(Object.keys(d.pending).length < 2000, 'Too many pending logins', 429);
          const auth = new URL(p.authUrl);
          const params = { scope: 'openid', response_type: 'id_token', response_mode: 'form_post', prompt: 'none', client_id: p.clientId, redirect_uri: redirect, login_hint: input.login_hint, state, nonce };
          if (input.lti_message_hint) params.lti_message_hint = input.lti_message_hint;
          for (const [key, value] of Object.entries(params)) auth.searchParams.set(key, value);
          trace.push(entry('authentication-request', { direction: 'sent', method: 'GET', url: p.authUrl, parameters: pick(params, Object.keys(params)) }, held()));
          d.pending[state] = { nonce, platformId: p.id, target, redirect, trace, expires: Date.now() + 5 * 60 * 1000 }; store.save();
          res.writeHead(302, { Location: auth.href }); return res.end();
        } catch (err) { refuse('login', err, context, trace); throw err; }
      }
      if (isLaunchPath(path, d.launchPaths) && req.method === 'POST') {
        let l; let trace = []; const context = { launchPath: path };
        try {
          const input = await body(req);
          const received = fields => entry('launch-request', { direction: 'received', method: 'POST', url: base + req.url, ...fields }, held());
          if (input.id_token || input.state || input.error) {
            context.version = '1.3';
            // Only the header of the ID token is noted: its claims are unverified until the signature is checked.
            let header; try { header = pick(jwtParts(input.id_token).header, ['alg', 'kid']); } catch { /* no readable ID token */ }
            trace.push(received({ parameters: pick(input, CALLBACK_PARAMETERS), ...(header ? { idTokenHeader: header } : {}) }));
            const pending = d.pending[input.state];
            insist(pending && pending.expires > Date.now(), 'Unknown, expired or replayed state');
            // Consume before the first await: concurrent duplicate callbacks cannot both validate.
            delete d.pending[input.state]; store.save();
            trace = [...(pending.trace ?? []), ...trace]; context.platformId = pending.platformId;
            insist(!input.error, `Platform refused authentication: ${String(input.error).slice(0, 200)}`);
            insist(new URL(pending.redirect ?? launchURL).pathname === path, 'Launch posted to a different URL than the login used');
            const p = d.platforms.find(p => p.id === pending.platformId); insist(p, 'Platform removed');
            const keyset = await traced(trace, 'keyset-download', p.jwksUrl, {}, p.origins, {}, r => { try { JSON.parse(r.body); return {}; } catch { return { error: 'Upstream returned invalid JSON' }; } });
            const jwks = jsonBody(keyset);
            const claims = jwtVerify(input.id_token, jwks, { issuer: p.issuer, audience: p.clientId });
            insist(claims.nonce === pending.nonce, 'Nonce mismatch');
            insist(!d.replays[`${p.id}:${claims.nonce}`], 'Replayed nonce');
            insist(p.deploymentIds.includes(claims[LTI + 'deployment_id']), 'Deployment mismatch');
            insist(claims[LTI + 'version'] === '1.3.0', 'Invalid LTI version');
            insist(claims[LTI + 'target_link_uri'] === pending.target, 'Target link mismatch');
            insist(claims.sub === undefined || (typeof claims.sub === 'string' && claims.sub.length > 0), 'Invalid subject');
            insist(Array.isArray(claims[LTI + 'roles']) && claims[LTI + 'roles'].every(role => typeof role === 'string'), 'Missing or invalid roles');
            const messageType = claims[LTI + 'message_type'];
            context.messageType = messageType;
            insist(['LtiResourceLinkRequest', 'LtiDeepLinkingRequest', 'LtiSubmissionReviewRequest'].includes(messageType), 'Unsupported message type');
            const warnings = [];
            if (messageType === 'LtiResourceLinkRequest') {
              const resourceId = claims[LTI + 'resource_link']?.id;
              if (allowNumericResourceLinkId && Number.isSafeInteger(resourceId)) warnings.push('Platform sent a numeric resource_link.id; LTI 1.3 requires a string. Compatibility option enabled; raw claim preserved.');
              else insist(typeof resourceId === 'string' && resourceId.length, 'resource_link.id must be a non-empty string');
            }
            if (messageType === 'LtiSubmissionReviewRequest') { insist(typeof claims[LTI + 'for_user']?.user_id === 'string' && claims[LTI + 'for_user'].user_id.length && claims[AGS + 'endpoint']?.lineitem, 'Missing submission review user or line item'); webURL(claims[AGS + 'endpoint'].lineitem); }
            if (messageType === 'LtiDeepLinkingRequest') { const settings = claims[DL + 'deep_linking_settings']; insist(settings && Array.isArray(settings.accept_types) && settings.deep_link_return_url, 'Missing Deep Linking settings'); webURL(settings.deep_link_return_url); }
            d.replays[`${p.id}:${claims.nonce}`] = Date.now() + 10 * 60 * 1000;
            l = store.addLaunch({ version: '1.3', platformId: p.id, messageType, launch: launchedAt(pending.target), claims, warnings, trace: trace.filter(step => step.type !== 'launch-request') });
          } else {
            insist(!(req.headers['content-type'] || '').startsWith('application/json'), 'LTI 1.1 and 2.0 launches require form encoding');
            Object.assign(context, { version: { 'LTI-1p0': '1.1', 'LTI-2p0': '2.0' }[input.lti_version], messageType: input.lti_message_type });
            trace.push(received({ parameters: pick(input, SIGNED_PARAMETERS) }));
            const proxy = input.lti_version === 'LTI-2p0' ? launchRegistration(d.lti2, input.oauth_consumer_key) : undefined;
            // LTI 2.0 launches are signed like 1.1 launches, with the tool proxy guid and shared secret.
            const consumer = proxy ? { id: proxy.id, secret: proxy.sharedSecret } : d.consumers.find(c => c.key === input.oauth_consumer_key);
            if (consumer) context[proxy ? 'registrationId' : 'consumerId'] = consumer.id;
            insist(consumer, input.lti_version === 'LTI-2p0' ? 'Unknown tool proxy' : 'Unknown consumer');
            const selection = !proxy && input.lti_message_type === SELECTION_REQUEST;
            insist((selection || input.lti_message_type === 'basic-lti-launch-request') && (proxy ? input.lti_version === 'LTI-2p0' : input.lti_version === 'LTI-1p0'), 'Unsupported LTI 1.1 or 2.0 message');
            insist((selection || input.resource_link_id) && input.oauth_nonce && input.oauth_signature_method === 'HMAC-SHA1' && (!input.oauth_version || input.oauth_version === '1.0'), 'Missing launch fields or unsupported signature');
            insist(/^\d+$/.test(input.oauth_timestamp || '') && Math.abs(now() - Number(input.oauth_timestamp)) <= 300, 'OAuth timestamp outside allowed window');
            const replay = `oauth:${consumer.id}:${input.oauth_nonce}`;
            insist(!d.replays[replay], 'Replayed OAuth nonce');
            insist(equal(input.oauth_signature, oauthSignature('POST', base + req.url, Object.entries(input), consumer.secret)), 'Invalid OAuth signature');
            if (selection) checkSelectionRequest(input);
            d.replays[replay] = Date.now() + 10 * 60 * 1000;
            const { oauth_signature, ...claims } = input;
            l = store.addLaunch({ ...(proxy ? { version: '2.0', registrationId: proxy.id } : { version: '1.1', consumerId: consumer.id }), messageType: input.lti_message_type, launch: launchedAt(base + req.url), claims });
          }
          res.writeHead(303, { Location: `/session/${l.id}` }); return res.end();
        } catch (err) { refuse('launch', err, context, trace); throw err; }
      }
      const sessionLabel = path.match(/^\/session\/([^/]+)\/label$/);
      if (sessionLabel && req.method === 'POST') {
        checkOrigin(req);
        const l = d.launches.find(l => l.id === sessionLabel[1]); insist(l, 'Launch not found', 404);
        setLabel(l, await body(req));
        res.writeHead(303, { Location: `/session/${l.id}` }); return res.end();
      }
      const session = path.match(/^\/session\/([^/]+)(\/actions)?$/);
      if (session) {
        const l = d.launches.find(l => l.id === session[1]); insist(l, 'Launch not found', 404);
        if (req.method === 'GET' && !session[2]) return sessionPage(res, l);
        if (req.method === 'POST' && session[2]) {
          checkOrigin(req); const input = await body(req);
          // In the update form a blank field means "keep the current value".
          if (input.action === 'update-lineitem') for (const name of UPDATE_FIELDS) if (input[name] === '') delete input[name];
          const result = await action(l, deepLinkingForm(input));
          const returnForm = result.JWT ? formPost(result.url, { JWT: result.JWT }) + pretty(result.claims) : result.fields ? formPost(result.url, result.fields) + pretty(result.contentItems) : null;
          return sessionPage(res, l, returnForm ?? pretty(result));
        }
      }
      insist(false, 'Not found', 404);
    } catch (err) {
      const status = err.status || (err.code === 'ERR_INVALID_URL' || err instanceof SyntaxError ? 400 : 500);
      const message = status === 500 ? 'Internal harness error' : err.message;
      if (status === 500) console.error(err);
      if ((req.headers.accept || '').includes('application/json') || req.url.startsWith('/api')) return json(res, status, { error: message });
      const closeRegistration = req.url.startsWith('/lti/register/') ? '<button id="registration-close">Return to platform</button><script src="/registration-close.js"></script>' : '';
      page(res, 'Request failed', `<section class="error" role="alert"><p>${e(message)}</p>${closeRegistration}<p><a href="/">Harness home</a></p></section>`, status);
    }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  return { server, store, baseUrl: base };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server } = createHarness();
  server.listen(Number(process.env.PORT || 8080), '0.0.0.0', () => console.log(`LTI harness listening on port ${process.env.PORT || 8080}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}
