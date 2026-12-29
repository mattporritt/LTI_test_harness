// Response shapes for Deep Linking 2.0, and the same shapes for LTI 1.1 content selection (Content-Item 1.0).
import { insist, webURL, escapeHTML as e, DL } from './protocol.js';
import { LTI_LINK_TYPE, acceptsMediaType } from './content-item.js';

export const MAX_ITEMS = 20;
export const FORM_ITEMS = 10;
const CONTENTS = ['echo', 'quiz'];
export const TYPES = ['ltiResourceLink', 'link', 'html', 'image', 'file'];
const SHARED_KEYS = ['type', 'title', 'text'];
const ITEM_KEYS = {
  ltiResourceLink: [...SHARED_KEYS, 'content', 'url', 'custom', 'icon', 'window', 'iframe', 'lineItem'],
  link: [...SHARED_KEYS, 'url', 'icon', 'thumbnail', 'embed', 'window', 'iframe'],
  html: [...SHARED_KEYS, 'html'],
  image: [...SHARED_KEYS, 'url', 'icon', 'thumbnail', 'width', 'height'],
  file: [...SHARED_KEYS, 'url', 'icon', 'thumbnail', 'mediaType', 'expiresAt'],
};
const DEFAULT_URLS = { link: '/', image: '/content/sample.png', file: '/content/sample.txt' };
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/;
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

const itemType = value => {
  const type = value ?? 'ltiResourceLink';
  insist(TYPES.includes(type), 'Unknown item type');
  return type;
};
// An icon or thumbnail: a URL, or an object with a URL and pixel sizes.
function image(value, name) {
  const result = options(typeof value === 'string' ? { url: value } : value, name, ['url']);
  link(result.url ?? '', `${name}.url`);
  return result;
}

function contentItem(value, launchURL) {
  insist(isObject(value), 'item must be an object');
  const type = itemType(value.type);
  const input = object(value, 'item', ITEM_KEYS[type]);
  const resource = type === 'ltiResourceLink';
  const title = text(input.title ?? (resource ? 'Harness activity' : `Harness ${type}`), 'title', 200);
  const item = { type };
  // An empty title is left out, to test what the platform does without it.
  if (title !== '') item.title = title;
  if (input.text !== undefined) item.text = text(input.text, 'text', 5000);
  if (type === 'html') {
    item.html = text(input.html ?? '<p>Harness <strong>HTML</strong> fragment</p>', 'html', 20000);
    insist(item.html !== '', 'html must not be empty');
    return item;
  }
  const url = input.url ?? (resource ? launchURL : new URL(DEFAULT_URLS[type], launchURL).href);
  // Only a resource link may leave the URL out. Use rawContentItems to send the others without one.
  if (!resource || url !== '') item.url = link(url, 'url');
  if (resource) {
    const content = input.content ?? 'echo';
    insist(CONTENTS.includes(content), 'Unknown content');
    item.custom = { harness_content: content, ...(input.custom === undefined ? {} : customValues(input.custom, 'custom')) };
  }
  for (const name of ['icon', 'thumbnail']) if (input[name] !== undefined) item[name] = image(input[name], name);
  if (input.window !== undefined) item.window = options(input.window, 'window', ['targetName', 'windowFeatures']);
  if (input.iframe !== undefined) {
    item.iframe = options(input.iframe, 'iframe', type === 'link' ? ['src'] : []);
    if (item.iframe.src !== undefined) link(item.iframe.src, 'iframe.src');
  }
  if (input.embed !== undefined) {
    const { html } = object(input.embed, 'embed', ['html']);
    insist(typeof html === 'string' && html.length, 'embed.html must be a string');
    item.embed = { html: text(html, 'embed.html', 20000) };
  }
  for (const name of ['width', 'height']) if (input[name] !== undefined) item[name] = size(input[name], name);
  if (type === 'file') {
    const mediaType = input.mediaType ?? (input.url === undefined ? 'text/plain' : undefined);
    if (mediaType !== undefined) {
      insist(typeof mediaType === 'string' && mediaType.length <= 200 && MEDIA_TYPE.test(mediaType), 'mediaType must be a media type such as text/plain');
      item.mediaType = mediaType;
    }
    if (input.expiresAt !== undefined) {
      insist(typeof input.expiresAt === 'string' && ISO_DATE.test(input.expiresAt) && !Number.isNaN(Date.parse(input.expiresAt)), 'expiresAt must be an ISO 8601 date and time with a zone');
      item.expiresAt = input.expiresAt;
    }
  }
  if (resource && input.lineItem !== false) item.lineItem = input.lineItem === undefined ? defaultLineItem(launchURL) : lineItem(input.lineItem, launchURL);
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
  if (items === undefined && raw === undefined && !Object.keys(messages).length) {
    const type = itemType(input.type);
    // A resource link keeps the original single item call.
    if (type === 'ltiResourceLink') return undefined;
    insist(input.content === undefined, `content only applies to ltiResourceLink, not ${type}`);
    const title = input.title ? String(input.title).slice(0, 200) : undefined;
    return { messages, list: [contentItem({ type, ...(title === undefined ? {} : { title }) }, launchURL)] };
  }
  insist(input.type === undefined && input.content === undefined && input.title === undefined, 'Set type, content and title on each item of items, not on the action');
  if (raw !== undefined) {
    // Deliberately unchecked: this is the explicit way to send an invalid response.
    insist(items === undefined, 'Use items or rawContentItems, not both');
    return { messages, raw };
  }
  insist(items === undefined || Array.isArray(items), 'items must be an array');
  const selected = items ?? [];
  insist(selected.length <= MAX_ITEMS, `At most ${MAX_ITEMS} items`);
  insist(selected.length < 2 || String(acceptMultiple) === 'true', 'Platform does not accept multiple items');
  return { messages, list: selected.map(item => contentItem(item, launchURL)) };
}

// The explicit test option to send a type that the platform does not accept.
export function ignoresAcceptTypes(input) {
  insist(input.ignoreAcceptTypes === undefined || typeof input.ignoreAcceptTypes === 'boolean', 'ignoreAcceptTypes must be true or false');
  return input.ignoreAcceptTypes === true;
}

/** The content_items, msg and errormsg claims of an LTI 1.3 response. */
export function deepLinkingClaims(input, settings, launchURL) {
  const ignore = ignoresAcceptTypes(input);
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
  for (const item of ignore ? [] : list) {
    insist(settings?.accept_types?.includes(item.type), `Platform does not accept ${item.type}`);
    // accept_media_types only applies to files. It uses the HTTP Accept format.
    const accepted = settings.accept_media_types;
    if (item.type === 'file' && item.mediaType && accepted?.length) insist(acceptsMediaType(accepted, item.mediaType), `Platform does not accept ${item.mediaType}`);
  }
  // A link's iframe needs a src. It is the link URL unless given.
  for (const item of list) if (item.type === 'link' && item.iframe) item.iframe = { src: item.url, ...item.iframe };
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

const IMAGE_TYPES = { gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp' };
/** The media type that a Content-Item 1.0 item of this type has. */
export function mediaTypeOf(item) {
  if (item.type === 'ltiResourceLink') return LTI_LINK_TYPE;
  if (item.type === 'image') return IMAGE_TYPES[item.url && new URL(item.url).pathname.split('.').pop().toLowerCase()] ?? 'image/png';
  if (item.type === 'file') return item.mediaType ?? 'application/octet-stream';
  return 'text/html';
}
const imageObject = ({ url, ...dimensions }) => ({ '@id': url, ...dimensions });

// The same item as Content-Item 1.0 writes it. Tag and submission review are not in 1.0, but Moodle reads them.
function linkItem(item) {
  const { type, window, iframe, icon, thumbnail, lineItem: grade, html, embed, width, height, ...rest } = item;
  insist(!embed, 'LTI 1.1 has no embed');
  insist(iframe?.src === undefined, 'LTI 1.1 has no iframe src');
  insist(html === undefined || rest.text === undefined, 'LTI 1.1 sends html as text, so it takes html or text, not both');
  const kinds = { ltiResourceLink: 'LtiLinkItem', file: 'FileItem' };
  const result = { '@type': kinds[type] ?? 'ContentItem', mediaType: mediaTypeOf(item), ...rest, ...(html === undefined ? {} : { text: html }) };
  if (icon) result.icon = imageObject(icon);
  if (thumbnail) result.thumbnail = imageObject(thumbnail);
  const advice = placementAdvice(item);
  if (advice) result.placementAdvice = advice;
  if (width !== undefined || height !== undefined) result.placementAdvice = { presentationDocumentTarget: 'embed', ...(width === undefined ? {} : { displayWidth: width }), ...(height === undefined ? {} : { displayHeight: height }) };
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
    mediaTypes: (list ?? []).map(mediaTypeOf),
    contentItems: raw !== undefined ? raw : { '@context': 'http://purl.imsglobal.org/ctx/lti/v1/ContentItem', '@graph': list.map(linkItem) },
  };
}

// The browser forms post flat fields; these turn them into the same input as the API. A blank field is not set.
function formItem(input, n) {
  const value = name => { const v = input[`item${n}_${name}`]; return v === undefined || v.trim() === '' ? undefined : v; };
  const given = entries => Object.fromEntries(entries.filter(([, v]) => v !== undefined));
  const number = name => value(name) === undefined ? undefined : Number(value(name));
  // Content and grade item are lists that always have a value, so they are only read for a resource link.
  // Any other field that does not suit the type is sent on, and refused.
  const resource = (value('type') ?? 'ltiResourceLink') === 'ltiResourceLink';
  const item = given([['type', value('type')], ['content', resource ? value('content') : undefined], ['title', value('title')], ['text', value('text')], ['html', value('html')], ['url', value('url')], ['custom', value('custom')], ['mediaType', value('mediaType')], ['expiresAt', value('expiresAt')], ['width', number('width')], ['height', number('height')]]);
  for (const name of ['icon', 'thumbnail']) if (value(name) !== undefined) item[name] = { url: value(name) };
  if (value('embed') !== undefined) item.embed = { html: value('embed') };
  if (value('window') !== undefined) item.window = given([['targetName', value('targetName')], ['width', number('windowWidth')], ['height', number('windowHeight')], ['windowFeatures', value('windowFeatures')]]);
  if (value('iframe') !== undefined) item.iframe = given([['src', value('iframeSrc')], ['width', number('iframeWidth')], ['height', number('iframeHeight')]]);
  if (!resource) return item;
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
  if (action !== 'deep-link') return input;
  if (shape === undefined) {
    const result = { ...input };
    // A ticked checkbox posts "on".
    if (result.ignoreAcceptTypes === 'on') result.ignoreAcceptTypes = true;
    // The content list always has a value, which only applies to a resource link.
    if (result.type !== undefined && result.type !== 'ltiResourceLink') delete result.content;
    return result;
  }
  insist(Object.values(input).every(value => typeof value === 'string'), 'Form fields must be text');
  const override = input.ignoreAcceptTypes === 'on' ? { ignoreAcceptTypes: true } : {};
  const messages = Object.fromEntries(['msg', 'errormsg'].filter(name => input[name]?.trim()).map(name => [name, input[name]]));
  if (shape === 'items') return { action, items: Array.from({ length: FORM_ITEMS }, (_, i) => i + 1).filter(n => input[`item${n}_include`] !== undefined).map(n => formItem(input, n)), ...override, ...messages };
  if (shape === 'none') return { action, items: [], ...messages };
  insist(shape === 'raw', 'Unknown response shape');
  let rawContentItems;
  try { rawContentItems = JSON.parse(input.rawContentItems); } catch { insist(false, 'Raw content items must be JSON'); }
  return { action, rawContentItems, ...messages };
}

const input = (name, label, value = '', type = 'text') => `<label>${label}<input name="${name}" type="${type}" value="${value}"${type === 'number' ? ' step="any"' : ''}></label>`;
const area = (name, label) => `<label>${label}<textarea name="${name}"></textarea></label>`;
// Types the platform does not accept stay hidden until the override is ticked (see /deep-linking.js).
const typeChoice = (name, accepted) => `<label>Type<select name="${name}">${TYPES.map(type => `<option value="${type}"${accepted.includes(type) ? '' : ' data-unaccepted disabled hidden'}${type === accepted[0] ? ' selected' : ''}>${type}${accepted.includes(type) ? '' : ' (not accepted)'}</option>`).join('')}</select></label>`;
const overrideCheck = () => '<label><input type="checkbox" name="ignoreAcceptTypes"> Offer and send types this platform does not accept (refusal test)</label>';
const check = (name, label, checked = false) => `<label><input type="checkbox" name="${name}"${checked ? ' checked' : ''}> ${label}</label>`;
const choice = (name, label, values) => `<label>${label}<select name="${name}">${values.map(([value, shown]) => `<option value="${value}">${shown}</option>`).join('')}</select></label>`;

function itemFields(n, accepted) {
  const name = field => `item${n}_${field}`;
  return `<details${n === 1 ? ' open' : ''}><summary>Item ${n}</summary>${check(name('include'), `Include item ${n}`, n === 1)}${typeChoice(name('type'), accepted)}${choice(name('content'), 'Content (ltiResourceLink)', [['echo', 'Claims explorer'], ['quiz', 'One-question quiz']])}${input(name('title'), 'Title', `Harness item ${n}`)}${area(name('text'), 'Text (optional)')}${input(name('url'), 'URL (blank uses the harness launch URL)')}${area(name('custom'), 'Custom parameters (key=value per line)')}${input(name('icon'), 'Icon URL (optional)')}${input(name('thumbnail'), 'Thumbnail URL (link, image, file)')}
  ${area(name('html'), 'HTML fragment (html)')}${area(name('embed'), 'Embed HTML (link)')}${input(name('width'), 'Width (image)', '', 'number')}${input(name('height'), 'Height (image)', '', 'number')}${input(name('mediaType'), 'Media type (file)')}${input(name('expiresAt'), 'Expires at, ISO 8601 (file)')}
  ${check(name('window'), 'Window options')}${input(name('targetName'), 'Window target name')}${input(name('windowWidth'), 'Window width', '', 'number')}${input(name('windowHeight'), 'Window height', '', 'number')}${input(name('windowFeatures'), 'Window features')}
  ${check(name('iframe'), 'Iframe options')}${input(name('iframeSrc'), 'Iframe src (link; blank uses the link URL)')}${input(name('iframeWidth'), 'Iframe width', '', 'number')}${input(name('iframeHeight'), 'Iframe height', '', 'number')}
  ${choice(name('grade'), 'Grade item', [['default', 'Harness default'], ['custom', 'Use the fields below'], ['none', 'No grade item']])}${input(name('scoreMaximum'), 'Score maximum (blank is 100)', '', 'number')}${input(name('label'), 'Grade label')}${input(name('resourceId'), 'Resource id')}${input(name('tag'), 'Tag')}${check(name('review'), 'Submission review')}${input(name('reviewUrl'), 'Review URL (blank uses the harness launch URL)')}${input(name('reviewLabel'), 'Review label')}${area(name('reviewCustom'), 'Review custom parameters (key=value per line)')}</details>`;
}

/** Shows or hides the types a platform does not accept, as the override is ticked. */
export const OVERRIDE_SCRIPT = `for (const box of document.querySelectorAll('input[name=ignoreAcceptTypes]')) {
  const update = () => { for (const option of box.form.querySelectorAll('option[data-unaccepted]')) option.disabled = option.hidden = !box.checked; };
  box.addEventListener('change', update); update();
}`;

/** The content picker and response forms in the launch inspector. `actionForm` posts them to this session. */
export function deepLinkingControls(actionForm, accepted) {
  const shape = value => `<input type="hidden" name="shape" value="${value}">`;
  const items = Array.from({ length: FORM_ITEMS }, (_, i) => itemFields(i + 1, accepted)).join('');
  const messages = input('msg', 'Message, msg (optional)') + input('errormsg', 'Error message, errormsg (optional)');
  const single = `<p>This platform accepts: <strong>${e(accepted.join(', ') || 'none of these types')}</strong></p>${typeChoice('type', accepted)}<label>Content (ltiResourceLink)<select name="content"><option value="echo">Claims explorer</option><option value="quiz">One-question quiz</option></select></label><label>Title<input name="title" value="Harness activity" required></label>${overrideCheck()}`;
  return `${actionForm('deep-link', single, 'Select content and prepare return')}<details><summary>Return items with your own values (up to ${FORM_ITEMS})</summary>${actionForm('deep-link', shape('items') + overrideCheck() + items + messages, 'Prepare return with these items')}<p>More than one item needs a platform that accepts multiple items.</p></details>
  <details><summary>Return no items, a cancel message or an error</summary>${actionForm('deep-link', shape('none') + messages, 'Prepare return without items')}</details>
  <details><summary>Return raw content_items (invalid message test)</summary>${actionForm('deep-link', shape('raw') + area('rawContentItems', 'content_items JSON, sent without checks') + messages, 'Prepare unchecked return')}<p>Use this only to test how a platform handles a bad response.</p></details><script src="/deep-linking.js"></script>`;
}
