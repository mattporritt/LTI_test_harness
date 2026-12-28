// Export the launches of a named run and compare two exports. Values that always change are replaced
// by markers, so a value that appears or disappears is still reported.
import { insist } from './protocol.js';

export const RUN_FORMAT = 'lti-harness-run';
const REDACTED = '[redacted]';
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} _.:-]{0,99}$/u;

// A run or scenario name. Empty or null clears it.
export function labelName(value, what) {
  if (value === null || value === '') return undefined;
  insist(typeof value === 'string' && NAME.test(value), `${what} must be 1 to 100 letters, digits, spaces or _ . : - and start with a letter or digit`);
  return value;
}

export function scenarioOf(launch) {
  return launch.scenario
    || launch.claims?.['https://purl.imsglobal.org/spec/lti/claim/custom']?.harness_scenario
    || launch.claims?.custom_harness_scenario
    || null;
}

export function listRuns(data) {
  const runs = new Map();
  for (const l of data.launches.filter(l => l.run)) {
    const run = runs.get(l.run) || { run: l.run, launches: 0, scenarios: [], unlabelled: 0 };
    const scenario = scenarioOf(l);
    run.launches++;
    if (!scenario) run.unlabelled++;
    else if (!run.scenarios.includes(scenario)) run.scenarios.push(scenario);
    runs.set(l.run, run);
  }
  return [...runs.values()];
}

// Applies `text` to every string and object key. `drop(key)` replaces the whole value.
export function mapStrings(value, text, drop = () => false) {
  if (typeof value === 'string') return text(value);
  if (Array.isArray(value)) return value.map(item => mapStrings(item, text, drop));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), drop(key) ? REDACTED : mapStrings(item, text, drop)]));
}

const SECRET_KEYS = /^(access_token|refresh_token|client_assertion|client_secret|shared_secret|tp_half_shared_secret|reg_password|secret|password|authorization|cookie|set-cookie|oauth_signature|id_token|jwt)$/i;
// Credentials that may sit inside a string, for example a platform debug page that repeats a request.
const scrubText = text => text
  .replace(/\b(Bearer\s+)(?!\[)[A-Za-z0-9._~+/=-]{8,}/g, `$1${REDACTED}`)
  .replace(/(oauth_signature(?:=|%3D)(?:"|&quot;)?)(?!\[)[^"&,\s<]+/g, `$1${REDACTED}`)
  .replace(/((?:client_assertion|access_token|client_secret|shared_secret|reg_password)=)(?!\[)[^"&,\s<]+/g, `$1${REDACTED}`)
  .replace(/((?:"|&quot;)(?:access_token|client_assertion|client_secret|shared_secret|reg_password)(?:"|&quot;)\s*:\s*(?:"|&quot;))(?!\[)[^"&]+/g, `$1${REDACTED}`)
  .replace(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted JWT]');

// Removes credentials. `secrets` are values the harness itself holds.
export function scrub(value, secrets = []) {
  const known = secrets.filter(s => typeof s === 'string' && s.length >= 8);
  return mapStrings(value, text => known.reduce((result, secret) => result.replaceAll(secret, REDACTED), scrubText(text)), key => SECRET_KEYS.test(key));
}

export function exportRun(data, name, toolOrigin) {
  const launches = data.launches.filter(l => l.run === name);
  insist(launches.length, 'Run not found', 404);
  const origins = new Set();
  for (const l of launches) {
    const platform = data.platforms.find(p => p.id === l.platformId);
    const owner = platform || data.consumers.find(c => c.id === l.consumerId) || data.lti2.find(r => r.id === l.registrationId);
    for (const origin of [platform?.issuer, ...(owner?.origins || [])]) if (origin) origins.add(origin);
  }
  const exported = {
    format: RUN_FORMAT, formatVersion: 1, run: name, exportedAt: new Date().toISOString(), toolOrigin,
    platformOrigins: [...origins],
    launches: launches.map(l => ({
      scenario: scenarioOf(l), createdAt: l.createdAt, version: l.version, messageType: l.messageType, claims: l.claims, warnings: l.warnings || [],
      // `safe` is the redacted copy kept when REDACT_CREDENTIALS=false.
      actions: l.actions.map(({ safe, result, error, ...a }) => ({ ...a, ...(result === undefined ? {} : { result: safe ?? result }), ...(error === undefined ? {} : { error: safe ?? error }) })),
    })),
  };
  // Through JSON, so an export used directly matches one that was downloaded.
  return scrub(JSON.parse(JSON.stringify(exported)), [...data.consumers.map(c => c.secret), ...data.lti2.map(r => r.sharedSecret)]);
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function checkExport(run, which) {
  insist(isObject(run) && run.format === RUN_FORMAT && run.formatVersion === 1, `${which} is not a run export`);
  insist(Array.isArray(run.launches) && run.launches.length, `${which} has no launches`);
  insist(run.launches.every(l => isObject(l) && isObject(l.claims) && Array.isArray(l.actions) && l.actions.every(a => isObject(a) && typeof a.action === 'string') && (l.scenario === null || typeof l.scenario === 'string')), `${which} has an invalid launch`);
  insist(Array.isArray(run.platformOrigins) && run.platformOrigins.every(o => typeof o === 'string' && o) && typeof run.toolOrigin === 'string' && run.toolOrigin, `${which} has invalid origins`);
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A URL move, as plain text, in URL-encoded form and with JSON's escaped slashes.
function mapper(maps) {
  const pairs = maps.flatMap(([from, to]) => [[from, to], [encodeURIComponent(from), encodeURIComponent(to)], [from.replaceAll('/', '\\/'), to.replaceAll('/', '\\/')]])
    .filter(([from], i, all) => all.findIndex(p => p[0] === from) === i);
  return text => pairs.reduce((result, [from, to]) => result.replaceAll(from, () => to), text);
}
function originReplacer(run) {
  const list = [[run.toolOrigin, '{tool}'], ...run.platformOrigins.map(o => [o, '{platform}'])]
    .flatMap(([origin, marker]) => [[origin.replace(/\/$/, ''), marker], [encodeURIComponent(origin.replace(/\/$/, '')), marker]])
    .sort((a, b) => b[0].length - a[0].length)
    // Do not match a longer host or port that starts the same way.
    .map(([origin, marker]) => [new RegExp(`${escapeRegExp(origin)}(?![A-Za-z0-9-]|\\.[A-Za-z0-9]|:\\d)`, 'g'), marker]);
  return text => list.reduce((result, [pattern, marker]) => result.replace(pattern, marker), text);
}

const VOLATILE = '<volatile>';
const VOLATILE_KEYS = new Set(['nonce', 'iat', 'exp', 'nbf', 'jti', 'state', 'oauth_nonce', 'oauth_timestamp', 'oauth_signature', 'oauth_body_hash', 'sesskey', 'timestamp', 'startedAt', 'submittedAt']);
const VOLATILE_HEADERS = new Set(['date', 'expires', 'last-modified', 'etag', 'content-length', 'set-cookie', 'age', 'x-request-id', 'connection', 'keep-alive', 'transfer-encoding']);
// Claim URLs are shortened in paths: `claims.context.id`, `claims.lti-ags:endpoint.lineitem`.
const short = key => key.replace('https://purl.imsglobal.org/spec/lti/claim/', '').replace(/^https:\/\/purl\.imsglobal\.org\/spec\/([^/]+)\/claim\//, '$1:');

function idKind(key, parent) {
  if (['sub', 'user_id', 'userId', 'lti11_legacy_user_id'].includes(key)) return 'user';
  if (key === 'id' && parent === 'context') return 'context';
  if (key === 'id' && parent === 'resource_link') return 'link';
  if (['context_id', 'contextId'].includes(key)) return 'context';
  if (['resource_link_id', 'resourceLinkId'].includes(key)) return 'link';
  if (['deployment_id', 'deploymentId'].includes(key)) return 'deployment';
  if (['aud', 'azp', 'iss'].includes(key)) return 'client';
  if (key === 'tool_consumer_instance_guid' || (key === 'guid' && parent === 'tool_platform')) return 'site';
  return undefined;
}
// Database ids inside platform URLs and the LTI 1.1 sourcedid.
const URL_IDS = [
  [/(services\.php\/)(\d+)(?=[/?]|$)/g, 'context'], [/(CourseSection\/)(\d+)/g, 'context'], [/(bindings\/)(\d+)/g, 'type'],
  [/(lineitems\/)(\d+)/g, 'lineitem'], [/(results\/)(\d+)/g, 'user'], [/(\/tool\/)(\d+)/g, 'type'],
  [/((?:[?&]|&amp;)type_?id=)(\d+)/g, 'type'], [/((?:[?&]|&amp;)user_id=)(\d+)/g, 'user'], [/((?:[?&]|&amp;)course=)(\d+)/g, 'context'],
  [/((?:[?&]|&amp;)(?:rlid|resource_link_id)=)(\d+)/g, 'link'], [/((?:[?&]|&amp;)instanceid=)(\d+)/g, 'activity'], [/((?:[?&]|&amp;)id=)(\d+)/g, 'record'],
];
const QUOTE = '(?:"|&quot;|\\\\")';
const SOURCEDID_IDS = [['instanceid', 'activity'], ['userid', 'user'], ['typeid', 'type']]
  .map(([name, kind]) => [new RegExp(`(${QUOTE}${name}${QUOTE}\\s*:\\s*${QUOTE}?)(\\d+)`, 'g'), kind]);
const SOURCEDID_VOLATILE = new RegExp(`(${QUOTE}(?:launchid|hash)${QUOTE}\\s*:\\s*${QUOTE}?)[0-9a-fA-F]+`, 'g');

// An id is wrapped in a token so ids can be matched between the two runs instead of compared as text.
const token = (kind, raw) => `\u0001${kind}\u0002${typeof raw}\u0002${raw}\u0001`;
const TOKEN = /\u0001([^\u0001\u0002]*)\u0002([^\u0001\u0002]*)\u0002([^\u0001]*)\u0001/g;

// Returns { scenario: [launch] } with volatile values marked and, unless strictIds, ids as tokens.
function normalise(run, maps, strictIds) {
  const move = mapper(maps);
  const origins = originReplacer(run);
  const string = value => {
    let text = origins(move(value))
      .replace(/(sesskey(?:=|%3D))[A-Za-z0-9]+/g, `$1${VOLATILE}`)
      .replace(/(<(imsx_messageIdentifier|imsx_messageRefIdentifier)>)[^<]*(<\/\2>)/g, `$1${VOLATILE}$3`)
      .replace(SOURCEDID_VOLATILE, `$1${VOLATILE}`);
    if (strictIds) return text;
    for (const [pattern, kind] of SOURCEDID_IDS) text = text.replace(pattern, (match, prefix, id) => prefix + token(kind, id));
    if (/\{(?:platform|tool)\}/.test(text)) for (const [pattern, kind] of URL_IDS) text = text.replace(pattern, (match, prefix, id) => prefix + token(kind, id));
    return text;
  };
  const walk = (value, key, parent) => {
    if (value !== null && value !== undefined) {
      if (VOLATILE_KEYS.has(key) || (parent === 'headers' && VOLATILE_HEADERS.has(key.toLowerCase()))) return VOLATILE;
      const kind = idKind(key, parent);
      if (kind && !strictIds && ['string', 'number'].includes(typeof value)) {
        const moved = typeof value === 'string' ? origins(move(value)) : value;
        // An issuer or audience that is a URL is not an id.
        return typeof moved === 'string' && moved.includes('{') ? moved : token(kind, moved);
      }
    }
    if (typeof value === 'string') return string(value);
    if (Array.isArray(value)) return value.map(item => walk(item, key, parent));
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(name => {
      const label = short(move(name));
      return [label, walk(value[name], label, key)];
    }));
  };
  const scenarios = new Map();
  const named = run.launches.filter(l => l.scenario).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  for (const l of named) {
    // Actions are matched by name and order, so one missing action does not shift the others.
    const actions = {};
    const claims = walk(l.claims, 'claims', '');
    for (const { action, at, safe, ...rest } of l.actions) (actions[action] ??= []).push(walk(rest, action, 'actions'));
    if (!scenarios.has(l.scenario)) scenarios.set(l.scenario, []);
    scenarios.get(l.scenario).push({ version: l.version, messageType: l.messageType, warnings: walk(l.warnings || [], 'warnings', ''), claims, actions });
  }
  return scenarios;
}

// Ids match when each reference id stands for one candidate id everywhere, and the other way round.
function idMatcher() {
  const forward = new Map(); const backward = new Map();
  const tokens = text => [...text.matchAll(TOKEN)];
  const shape = value => typeof value === 'string' ? value.replace(TOKEN, '\u0001$1 $2\u0001') : value;
  return (x, y) => {
    if (JSON.stringify(shape(x)) !== JSON.stringify(shape(y))) return false;
    if (typeof x !== 'string') return true;
    const right = tokens(y);
    const pairs = tokens(x).map(([, kind, , a], i) => [`${kind} ${a}`, `${kind} ${right[i][3]}`]);
    if (pairs.some(([a, b]) => (forward.has(a) && forward.get(a) !== b) || (backward.has(b) && backward.get(b) !== a))) return false;
    for (const [a, b] of pairs) { forward.set(a, b); backward.set(b, a); }
    return true;
  };
}
const readable = value => typeof value === 'string' ? value.replace(TOKEN, (match, kind, type, raw) => `<${type === 'number' ? 'numeric ' : ''}${kind} ${raw}>`) : value;

function flatten(value, path = '', out = new Map()) {
  const entries = Array.isArray(value) ? value.map((item, i) => [`${path}[${i}]`, item]) : isObject(value) ? Object.entries(value).map(([k, item]) => [path ? `${path}.${k}` : k, item]) : [];
  if (!entries.length) out.set(path, value);
  else for (const [name, item] of entries) flatten(item, name, out);
  return out;
}

// Site version numbers differ between code trees without any change in launch behaviour.
const DEFAULT_IGNORES = [/\.claims\.tool_platform\.version$/, /\.claims\.tool_consumer_info_version$/];
const lines = value => (Array.isArray(value) ? value : String(value ?? '').split('\n')).map(v => typeof v === 'string' ? v.trim() : v).filter(v => v !== '');

export function compareOptions(input = {}) {
  const maps = lines(input.map).map(entry => {
    insist(typeof entry === 'string' && entry.indexOf('=') > 0, 'Each map must be FROM=TO');
    const at = entry.indexOf('=');
    return [entry.slice(0, at), entry.slice(at + 1)];
  });
  const ignore = lines(input.ignore).map(entry => {
    insist(typeof entry === 'string', 'Each ignore rule must be a regular expression');
    try { return new RegExp(entry); } catch { insist(false, `Invalid ignore expression: ${entry}`); }
  });
  const flag = (value, fallback) => value === undefined ? fallback : ![false, 'false', ''].includes(value);
  return { maps, ignore, strictIds: flag(input.strictIds, false), defaultIgnores: flag(input.defaultIgnores, true) };
}

// Maps apply to the candidate only.
export function compareRuns(reference, candidate, options = {}) {
  checkExport(reference, 'Reference');
  checkExport(candidate, 'Candidate');
  const { maps, ignore, strictIds, defaultIgnores } = compareOptions(options);
  const rules = [...(defaultIgnores ? DEFAULT_IGNORES : []), ...ignore];
  const differences = []; let ignored = 0;
  for (const [side, run] of [['reference', reference], ['candidate', candidate]]) {
    for (const l of run.launches.filter(l => !l.scenario)) differences.push({ kind: 'unlabelled', path: `${side} ${l.version} ${l.messageType} launched ${l.createdAt}` });
  }
  const a = normalise(reference, [], strictIds);
  const b = normalise(candidate, maps, strictIds);
  const names = [...new Set([...a.keys(), ...b.keys()])].sort();
  const values = [];
  for (const name of names) {
    const left = a.get(name) || []; const right = b.get(name) || [];
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const path = `${name}[${i}]`;
      if (!left[i] || !right[i]) {
        differences.push({ kind: left[i] ? 'only-reference' : 'only-candidate', path });
        continue;
      }
      const x = flatten(left[i], path); const y = flatten(right[i], path);
      for (const key of [...new Set([...x.keys(), ...y.keys()])].sort()) values.push([key, x, y]);
    }
  }
  // Ids that are identical in the same place are matched first, so a changed id is reported where it changed.
  const matches = idMatcher();
  for (const [key, x, y] of values) if (x.has(key) && x.get(key) === y.get(key)) matches(x.get(key), y.get(key));
  for (const [key, x, y] of values) {
    if (x.has(key) && y.has(key) && matches(x.get(key), y.get(key))) continue;
    if (rules.some(rule => rule.test(key))) { ignored++; continue; }
    if (!y.has(key)) differences.push({ kind: 'only-reference', path: key, reference: readable(x.get(key)) });
    else if (!x.has(key)) differences.push({ kind: 'only-candidate', path: key, candidate: readable(y.get(key)) });
    else differences.push({ kind: 'changed', path: key, reference: readable(x.get(key)), candidate: readable(y.get(key)) });
  }
  return { equal: !differences.length, scenarios: names, ignored, differences };
}

export function formatDifference({ kind, path, reference, candidate }) {
  const show = value => value === undefined ? '' : ` ${JSON.stringify(value)}`;
  if (kind === 'unlabelled') return `UNLABELLED ${path}`;
  if (kind === 'changed') return `CHANGED ${path}: reference${show(reference)} candidate${show(candidate)}`;
  return `${kind === 'only-reference' ? 'ONLY IN REFERENCE' : 'ONLY IN CANDIDATE'} ${path}${kind === 'only-reference' ? show(reference) : show(candidate)}`;
}
