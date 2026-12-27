import { insist, webURL } from './protocol.js';

export const LINEITEM_TYPE = 'application/vnd.ims.lis.v2.lineitem+json';
// Line item fields that update-lineitem can change.
export const UPDATE_FIELDS = ['label', 'scoreMaximum', 'resourceId', 'tag'];
// AGS says a tool must not change these.
const FIXED_FIELDS = ['id', 'resourceLinkId'];
const FILTERS = { resourceLinkId: 'resource_link_id', resourceId: 'resource_id', tag: 'tag', limit: 'limit' };

// Empty strings come from blank form fields and mean the option is not set.
const supplied = value => value !== undefined && value !== null && value !== '';
function text(value, name, max = 1000) {
  insist(typeof value === 'string' && value.length <= max, `Invalid ${name}`);
  return value;
}

/** The requested token scopes, when the caller overrides them to test a refusal. */
export function scopeOverride(input) {
  if (!supplied(input.scope)) return undefined;
  const scopes = text(input.scope, 'scope', 2000).split(/\s+/).filter(Boolean);
  insist(scopes.length, 'Invalid scope');
  return scopes;
}

/** Adds the list filters to the advertised collection URL, which is otherwise kept as sent. */
export function filteredURL(url, input) {
  const query = new URLSearchParams();
  for (const [name, parameter] of Object.entries(FILTERS)) {
    if (!supplied(input[name])) continue;
    insist(['string', 'number'].includes(typeof input[name]) && String(input[name]).length <= 1000, `Invalid ${name}`);
    query.set(parameter, String(input[name]));
  }
  insist(!query.has('limit') || /^[1-9]\d{0,8}$/.test(query.get('limit')), 'limit must be a positive whole number');
  if (!query.size) return url;
  insist(!supplied(input.pageUrl), 'pageUrl already carries its query; do not combine it with resourceLinkId, resourceId, tag or limit');
  webURL(url);
  return url + (url.includes('?') ? '&' : '?') + query;
}

/** resourceId and tag for a new line item: defaults when not supplied, left out when empty. */
export function newLineitemIds(input) {
  const ids = {};
  for (const [name, fallback] of [['resourceId', 'harness-quiz'], ['tag', 'harness']]) {
    const value = Object.hasOwn(input, name) ? text(input[name], name) : fallback;
    if (value !== '') ids[name] = value;
  }
  return ids;
}

/** Checks an update request before anything is sent to the platform. */
export function lineitemChanges(input) {
  for (const name of FIXED_FIELDS) insist(!Object.hasOwn(input, name), `${name} cannot be changed`);
  const changes = {};
  if (input.label !== undefined) {
    insist(text(input.label, 'label', 200) !== '', 'label cannot be empty');
    changes.label = input.label;
  }
  if (input.scoreMaximum !== undefined) {
    const value = Number(input.scoreMaximum);
    insist(['number', 'string'].includes(typeof input.scoreMaximum) && Number.isFinite(value) && value > 0, 'scoreMaximum must be a positive number');
    changes.scoreMaximum = value;
  }
  for (const name of ['resourceId', 'tag']) if (input[name] !== undefined) changes[name] = text(input[name], name);
  const list = typeof input.omitFields === 'string' ? input.omitFields.split(',') : input.omitFields ?? [];
  insist(Array.isArray(list) && list.length <= 50 && list.every(name => typeof name === 'string'), 'omitFields must be a list of field names');
  const omit = [...new Set(list.map(name => name.trim()).filter(Boolean))];
  for (const name of omit) {
    insist(!FIXED_FIELDS.includes(name), `${name} cannot be omitted`);
    insist(!Object.hasOwn(changes, name), `${name} cannot be both changed and omitted`);
  }
  return { changes, omit };
}

/** What happened to each omitted field. The spec does not say, so this is not a pass or fail. */
export function omissionObservation(omit, before, after) {
  const value = (item, name) => item && Object.hasOwn(item, name) ? item[name] : '(absent)';
  return { omitted: omit, fields: Object.fromEntries(omit.map(name => [name, { before: value(before, name), after: value(after, name) }])) };
}
