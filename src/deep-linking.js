// Response shapes for Deep Linking 2.0, and the same shapes for LTI 1.1 content selection (Content-Item 1.0).
import { insist, webURL, DL } from './protocol.js';

export const MAX_ITEMS = 20;
export const FORM_ITEMS = 10;
const CONTENTS = ['echo', 'quiz'];
const ITEM_KEYS = ['content', 'title', 'text', 'url', 'custom', 'icon', 'window', 'iframe', 'lineItem'];
const LINE_ITEM_KEYS = ['scoreMaximum', 'label', 'resourceId', 'tag', 'submissionReview'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function object(value, name, keys) {
  insist(isObject(value), `${name} must be an object`);
  const unknown = Object.keys(value).find(key => !keys.includes(key));
  insist(unknown === undefined, `Unknown ${name} field: ${String(unknown).slice(0, 50)}`);
  return value;
}
function text(value, name, max) {
  insist(typeof value === 'string' && value.length <= max, `${name} must be a string of at most ${max} characters`);
  return value;
}
function link(value, name) {
  text(value, name, 2000);
  try { webURL(value); } catch { insist(false, `${name} must be an HTTP(S) URL without credentials or fragment`); }
  return value;
}
/** Custom parameters: an object of strings, or key=value lines. */
export function customValues(value, name) {
  let map = value;
  if (typeof value === 'string') map = Object.fromEntries(value.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const i = line.indexOf('=');
    insist(i > 0, `${name} lines must be key=value`);
    return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
  }));
  insist(isObject(map) && Object.keys(map).length <= 100, `${name} must be an object`);
  for (const [key, v] of Object.entries(map)) insist(key.length > 0 && key.length <= 200 && typeof v === 'string' && v.length <= 2000, `${name} keys and values must be strings`);
  return map;
}
function size(value, name) {
  insist(Number.isInteger(value) && value > 0, `${name} must be a positive whole number`);
  return value;
}
/** The icon, window and iframe objects: optional strings and pixel sizes. */
function options(value, name, strings) {
  const input = object(value, name, [...strings, 'width', 'height']);
  return Object.fromEntries(Object.entries(input).map(([key, v]) => [key, ['width', 'height'].includes(key) ? size(v, `${name}.${key}`) : text(v, `${name}.${key}`, 2000)]));
}
const review = launchURL => ({ url: launchURL, label: 'Review harness submission' });
const defaultLineItem = launchURL => ({ scoreMaximum: 100, label: 'Harness grade', resourceId: 'harness-quiz', tag: 'harness', submissionReview: review(launchURL) });

function lineItem(value, launchURL) {
  const input = object(value, 'lineItem', LINE_ITEM_KEYS);
  const scoreMaximum = input.scoreMaximum ?? 100;
  insist(typeof scoreMaximum === 'number' && Number.isFinite(scoreMaximum) && scoreMaximum > 0, 'lineItem.scoreMaximum must be a positive number');
  const result = { scoreMaximum };
  for (const name of ['label', 'resourceId', 'tag']) if (input[name] !== undefined) result[name] = text(input[name], `lineItem.${name}`, 255);
  if (input.submissionReview !== undefined && input.submissionReview !== false) {
    const given = object(input.submissionReview, 'submissionReview', ['url', 'label', 'custom']);
    const sent = review(launchURL);
    // An empty URL leaves it out, so the platform launches the resource's own URL.
    if (given.url === '') delete sent.url; else if (given.url !== undefined) sent.url = link(given.url, 'submissionReview.url');
    if (given.label !== undefined) sent.label = text(given.label, 'submissionReview.label', 255);
    if (given.custom !== undefined) sent.custom = customValues(given.custom, 'submissionReview.custom');
    result.submissionReview = sent;
  }
  return result;
}

function resourceLink(value, launchURL) {
  const input = object(value, 'item', ITEM_KEYS);
  const content = input.content ?? 'echo';
  insist(CONTENTS.includes(content), 'Unknown content');
  const title = text(input.title ?? 'Harness activity', 'title', 200);
  const url = input.url ?? launchURL;
  const item = { type: 'ltiResourceLink' };
  // An empty title or URL is left out, to test what the platform does without it.
  if (title !== '') item.title = title;
  if (input.text !== undefined) item.text = text(input.text, 'text', 5000);
  if (url !== '') item.url = link(url, 'url');
  item.custom = { harness_content: content, ...(input.custom === undefined ? {} : customValues(input.custom, 'custom')) };
  if (input.icon !== undefined) {
    item.icon = options(typeof input.icon === 'string' ? { url: input.icon } : input.icon, 'icon', ['url']);
    link(item.icon.url ?? '', 'icon.url');
  }
  if (input.window !== undefined) item.window = options(input.window, 'window', ['targetName', 'windowFeatures']);
  if (input.iframe !== undefined) item.iframe = options(input.iframe, 'iframe', []);
  if (input.lineItem !== false) item.lineItem = input.lineItem === undefined ? defaultLineItem(launchURL) : lineItem(input.lineItem, launchURL);
  return item;
}

// Reads the shape options of a deep-link action. Returns undefined for the original single item call.
function requestedShape(input, acceptMultiple, launchURL) {
  const { items, msg, errormsg, rawContentItems: raw } = input;
  const messages = {};
  for (const [name, value] of [['msg', msg], ['errormsg', errormsg]]) {
    if (value === undefined) continue;
    insist(value !== '', `${name} must not be empty`);
    messages[name] = text(value, name, 2000);
  }
  if (items === undefined && raw === undefined && !Object.keys(messages).length) return undefined;
  insist(input.content === undefined && input.title === undefined, 'Set content and title on each item of items, not on the action');
  if (raw !== undefined) {
    // Deliberately unchecked: this is the explicit way to send an invalid response.
    insist(items === undefined, 'Use items or rawContentItems, not both');
    return { messages, raw };
  }
  insist(items === undefined || Array.isArray(items), 'items must be an array');
  const selected = items ?? [];
  insist(selected.length <= MAX_ITEMS, `At most ${MAX_ITEMS} items`);
  insist(selected.length < 2 || String(acceptMultiple) === 'true', 'Platform does not accept multiple items');
  return { messages, list: selected.map(item => resourceLink(item, launchURL)) };
}

/** The content_items, msg and errormsg claims of an LTI 1.3 response. */
export function deepLinkingClaims(input, settings, launchURL) {
  const shape = requestedShape(input, settings?.accept_multiple, launchURL);
  const claims = Object.fromEntries(Object.entries(shape?.messages ?? {}).map(([name, value]) => [DL + name, value]));
  if (shape && shape.raw !== undefined) return { ...claims, [DL + 'content_items']: shape.raw };
  let list = shape?.list;
  if (!list) {
    // The original single item call. Its defaults and lenient title handling stay as they were.
    const content = input.content || 'echo';
    insist(CONTENTS.includes(content), 'Unknown content');
    list = [{ type: 'ltiResourceLink', title: String(input.title || 'Harness activity').slice(0, 200), url: launchURL, custom: { harness_content: content }, lineItem: defaultLineItem(launchURL) }];
  }
  insist(!list.length || settings?.accept_types?.includes('ltiResourceLink'), 'Platform does not accept ltiResourceLink');
  if (settings?.accept_lineitem === false) for (const item of list) delete item.lineItem;
  return { ...claims, [DL + 'content_items']: list };
}

// Content-Item 1.0 offers one way to open an item, and has no window features.
function placementAdvice({ window, iframe }) {
  insist(!window || !iframe, 'LTI 1.1 items take window or iframe options, not both');
  const options = window ?? iframe;
  if (!options) return undefined;
  insist(options.windowFeatures === undefined, 'LTI 1.1 has no windowFeatures');
  const advice = { presentationDocumentTarget: window ? 'window' : 'iframe' };
  if (options.targetName !== undefined) advice.windowTarget = options.targetName;
  if (options.width !== undefined) advice.displayWidth = options.width;
  if (options.height !== undefined) advice.displayHeight = options.height;
  return advice;
}

// The same item as Content-Item 1.0 writes it. Tag and submission review are not in 1.0, but Moodle reads them.
function linkItem(item) {
  const { type, window, iframe, icon, lineItem: grade, ...rest } = item;
  const result = { '@type': 'LtiLinkItem', mediaType: 'application/vnd.ims.lti.v1.ltilink', ...rest };
  if (icon) { const { url, ...dimensions } = icon; result.icon = { '@id': url, ...dimensions }; }
  const advice = placementAdvice(item);
  if (advice) result.placementAdvice = advice;
  if (grade) {
    const { scoreMaximum, resourceId, ...extra } = grade;
    result.lineItem = {
      '@type': 'LineItem', reportingMethod: 'http://purl.imsglobal.org/ctx/lis/v2p1/Result#totalScore', ...extra,
      ...(resourceId === undefined ? {} : { assignedActivity: { activityId: resourceId } }),
      scoreConstraints: { '@type': 'NumericLimits', normalMaximum: scoreMaximum, totalMaximum: scoreMaximum },
    };
  }
  return result;
}

/** The shape of an LTI 1.1 ContentItemSelection, or undefined for the original single item call. */
export function selectionShape(input, request, launchURL) {
  const shape = requestedShape(input, request.accept_multiple, launchURL);
  if (!shape) return undefined;
  const { messages, raw, list } = shape;
  return {
    fields: Object.fromEntries(Object.entries(messages).map(([name, value]) => [`lti_${name}`, value])),
    items: list?.length ?? 0,
    contentItems: raw !== undefined ? raw : { '@context': 'http://purl.imsglobal.org/ctx/lti/v1/ContentItem', '@graph': list.map(linkItem) },
  };
}

// The browser forms post flat fields; these turn them into the same input as the API. A blank field is not set.
function formItem(input, n) {
  const value = name => { const v = input[`item${n}_${name}`]; return v === undefined || v.trim() === '' ? undefined : v; };
  const given = entries => Object.fromEntries(entries.filter(([, v]) => v !== undefined));
  const number = name => value(name) === undefined ? undefined : Number(value(name));
  const item = given([['content', value('content')], ['title', value('title')], ['text', value('text')], ['url', value('url')], ['custom', value('custom')]]);
  if (value('icon') !== undefined) item.icon = { url: value('icon') };
  if (value('window') !== undefined) item.window = given([['targetName', value('targetName')], ['width', number('windowWidth')], ['height', number('windowHeight')], ['windowFeatures', value('windowFeatures')]]);
  if (value('iframe') !== undefined) item.iframe = given([['width', number('iframeWidth')], ['height', number('iframeHeight')]]);
  if (value('grade') === 'none') item.lineItem = false;
  else if (value('grade') === 'custom') {
    item.lineItem = given([['scoreMaximum', number('scoreMaximum')], ['label', value('label')], ['resourceId', value('resourceId')], ['tag', value('tag')]]);
    if (value('review') !== undefined) item.lineItem.submissionReview = given([['url', value('reviewUrl')], ['label', value('reviewLabel')], ['custom', value('reviewCustom')]]);
  }
  return item;
}

/** Turn a submitted "shape" form into a deep-link action. Other input is returned unchanged. */
export function deepLinkingForm(input) {
  const { action, shape } = input;
  if (action !== 'deep-link' || shape === undefined) return input;
  insist(Object.values(input).every(value => typeof value === 'string'), 'Form fields must be text');
  const messages = Object.fromEntries(['msg', 'errormsg'].filter(name => input[name]?.trim()).map(name => [name, input[name]]));
  if (shape === 'items') return { action, items: Array.from({ length: FORM_ITEMS }, (_, i) => i + 1).filter(n => input[`item${n}_include`] !== undefined).map(n => formItem(input, n)), ...messages };
  if (shape === 'none') return { action, items: [], ...messages };
  insist(shape === 'raw', 'Unknown response shape');
  let rawContentItems;
  try { rawContentItems = JSON.parse(input.rawContentItems); } catch { insist(false, 'Raw content items must be JSON'); }
  return { action, rawContentItems, ...messages };
}

const input = (name, label, value = '', type = 'text') => `<label>${label}<input name="${name}" type="${type}" value="${value}"${type === 'number' ? ' step="any"' : ''}></label>`;
const area = (name, label) => `<label>${label}<textarea name="${name}"></textarea></label>`;
const check = (name, label, checked = false) => `<label><input type="checkbox" name="${name}"${checked ? ' checked' : ''}> ${label}</label>`;
const choice = (name, label, values) => `<label>${label}<select name="${name}">${values.map(([value, shown]) => `<option value="${value}">${shown}</option>`).join('')}</select></label>`;

function itemFields(n) {
  const name = field => `item${n}_${field}`;
  return `<details${n === 1 ? ' open' : ''}><summary>Item ${n}</summary>${check(name('include'), `Include item ${n}`, n === 1)}${choice(name('content'), 'Content', [['echo', 'Claims explorer'], ['quiz', 'One-question quiz']])}${input(name('title'), 'Title', `Harness item ${n}`)}${area(name('text'), 'Text (optional)')}${input(name('url'), 'URL (blank uses the harness launch URL)')}${area(name('custom'), 'Custom parameters (key=value per line)')}${input(name('icon'), 'Icon URL (optional)')}
  ${check(name('window'), 'Window options')}${input(name('targetName'), 'Window target name')}${input(name('windowWidth'), 'Window width', '', 'number')}${input(name('windowHeight'), 'Window height', '', 'number')}${input(name('windowFeatures'), 'Window features')}
  ${check(name('iframe'), 'Iframe options')}${input(name('iframeWidth'), 'Iframe width', '', 'number')}${input(name('iframeHeight'), 'Iframe height', '', 'number')}
  ${choice(name('grade'), 'Grade item', [['default', 'Harness default'], ['custom', 'Use the fields below'], ['none', 'No grade item']])}${input(name('scoreMaximum'), 'Score maximum (blank is 100)', '', 'number')}${input(name('label'), 'Grade label')}${input(name('resourceId'), 'Resource id')}${input(name('tag'), 'Tag')}${check(name('review'), 'Submission review')}${input(name('reviewUrl'), 'Review URL (blank uses the harness launch URL)')}${input(name('reviewLabel'), 'Review label')}${area(name('reviewCustom'), 'Review custom parameters (key=value per line)')}</details>`;
}

/** The extra response forms in the launch inspector. `actionForm` posts them to this session. */
export function deepLinkingControls(actionForm) {
  const shape = value => `<input type="hidden" name="shape" value="${value}">`;
  const items = Array.from({ length: FORM_ITEMS }, (_, i) => itemFields(i + 1)).join('');
  const messages = input('msg', 'Message, msg (optional)') + input('errormsg', 'Error message, errormsg (optional)');
  return `<details><summary>Return items with your own values (up to ${FORM_ITEMS})</summary>${actionForm('deep-link', shape('items') + items + messages, 'Prepare return with these items')}<p>More than one item needs a platform that accepts multiple items.</p></details>
  <details><summary>Return no items, a cancel message or an error</summary>${actionForm('deep-link', shape('none') + messages, 'Prepare return without items')}</details>
  <details><summary>Return raw content_items (invalid message test)</summary>${actionForm('deep-link', shape('raw') + area('rawContentItems', 'content_items JSON, sent without checks') + messages, 'Prepare unchecked return')}<p>Use this only to test how a platform handles a bad response.</p></details>`;
}
