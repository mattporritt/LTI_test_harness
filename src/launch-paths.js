// The URLs that accept launches: /lti/launch, and a registered list of /lti/launch/{name}.
// Any query string is allowed on a registered URL and is recorded with the launch.
import { insist } from './protocol.js';

export const LAUNCH_PATH = '/lti/launch';
export const MAX_NAMES = 10;
const MAX_URL = 2000;
const NAME = /^[A-Za-z0-9_-]{1,50}$/;

// The saved settings are { names, contentSelection }. A field that is not sent keeps its value.
export function updateLaunchPaths(current, input) {
  const unknown = Object.keys(input).find(key => !['names', 'contentSelection'].includes(key));
  insist(unknown === undefined, `Unknown field: ${unknown}`);
  let { names, contentSelection } = current;
  if (Object.hasOwn(input, 'names')) {
    const list = typeof input.names === 'string' ? input.names.split(',').map(s => s.trim()).filter(Boolean) : input.names;
    insist(Array.isArray(list) && list.every(name => typeof name === 'string' && NAME.test(name)), 'Launch names must be 1 to 50 letters, digits, _ or -');
    names = [...new Set(list)];
    insist(names.length <= MAX_NAMES, `At most ${MAX_NAMES} launch names`);
  }
  // Empty or null uses /lti/launch.
  if (Object.hasOwn(input, 'contentSelection')) contentSelection = input.contentSelection === '' ? null : input.contentSelection;
  insist(contentSelection === null || names.includes(contentSelection), 'contentSelection must be one of the launch names, or empty');
  return { names, contentSelection };
}

const launchURL = (base, name) => `${base}${LAUNCH_PATH}${name ? `/${name}` : ''}`;
export const launchURLs = (base, { names }) => [null, ...names].map(name => launchURL(base, name));
export const contentSelectionURL = (base, { contentSelection }) => launchURL(base, contentSelection);

/** Whether a request path accepts launches. */
export const isLaunchPath = (path, { names }) => path === LAUNCH_PATH || names.some(name => path === `${LAUNCH_PATH}/${name}`);

/** The registered URL, without query, that a target_link_uri belongs to. Compared as text, so nothing is normalised. */
export function redirectFor(target, base, config) {
  const redirect = typeof target === 'string' && target.length <= MAX_URL && !target.includes('#')
    && launchURLs(base, config).find(url => target === url || target.startsWith(`${url}?`));
  insist(redirect, 'Unregistered target_link_uri');
  return redirect;
}

/** What a launch record says about the URL used. */
export function launchedAt(url) {
  const { pathname } = new URL(url);
  const at = url.indexOf('?');
  return { url, name: pathname.slice(LAUNCH_PATH.length + 1) || null, query: at < 0 ? '' : url.slice(at + 1) };
}
