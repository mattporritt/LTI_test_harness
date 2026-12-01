import { randomUUID, randomBytes } from 'node:crypto';
import { insist, equal, webURL, oauthSignature, oauthHeader } from './protocol.js';

// LTI 2.0: tool proxy registration, launches signed with the proxy shared secret, and a Tool Settings client.
// Not covered: re-registration and other 2.0 services.
export const TOOL_PROXY_TYPE = 'application/vnd.ims.lti.v2.toolproxy+json';
// LTI 2.0 names this as the profile's response media type (written ToolConsumerProfile+json in the
// spec; media types are case-insensitive). The spec does not require an Accept header, but asking for
// the profile type is ordinary content negotiation. Moodle's exact, case-sensitive match against the
// lowercase form is why this exact value is sent; other platforms accept it too.
export const PROFILE_TYPE = 'application/vnd.ims.lti.v2.toolconsumerprofile+json';
export const DEFAULT_TOOL_SERVICES = ['tcp:ToolProxy.collection'];
const PROXY_SERVICE_ID = 'ToolProxy.collection';
export const SETTINGS_SCOPE = 'https://purl.imsglobal.org/spec/lti-ts/scope/toolsetting';
// Tool Settings media types: the full JSON-LD graph and the simple key/value form.
export const SETTINGS_TYPE = 'application/vnd.ims.lti.v2.toolsettings+json';
export const SETTINGS_SIMPLE_TYPE = 'application/vnd.ims.lti.v2.toolsettings.simple+json';
// Launch parameters (2.0 top level, 1.3 inside the custom claim) that carry each settings URL.
// A proxy that requests a settings service also asks (via message parameters) for its URL to be sent in
// each launch; the platform substitutes the variable. Moodle sends these as custom_<name>.
export const SETTINGS_PARAMETERS = [
  { service: 'ToolProxySettings', name: 'system_setting_url', variable: 'ToolProxy.custom.url' },
  { service: 'ToolProxyBindingSettings', name: 'context_setting_url', variable: 'ToolProxyBinding.custom.url' },
  { service: 'LtiLinkSettings', name: 'link_setting_url', variable: 'LtiLink.custom.url' },
];
export const SETTINGS_LEVELS = { system: 'system_setting_url', context: 'context_setting_url', link: 'link_setting_url' };
const SECRET_PLACEHOLDER = '[redacted]';

// Services are plain ids (for example "tcp:NoSuchService"); anything is allowed on purpose
// so that invalid proxies can be sent to the platform under test.
export function parseToolServices(value) {
  if (value === undefined || value === null || value === '') return [...DEFAULT_TOOL_SERVICES];
  const list = Array.isArray(value) ? value : String(value).split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  insist(list.length <= 50 && list.every(s => typeof s === 'string' && s.length > 0 && s.length <= 300), 'Invalid toolServices');
  return [...new Set(list)];
}

export function parseOrigins(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',').map(s => s.trim()).filter(Boolean);
  insist(list.length > 0 && list.length <= 20, 'Supply trusted Moodle origins');
  return [...new Set(list.map(v => {
    const u = webURL(v);
    insist(u.pathname === '/' && !u.search, 'Trusted origins must not contain paths or queries');
    return u.origin;
  }))];
}

// Find where the platform offers a service, from the consumer profile's service_offered list.
export function serviceEndpoint(profile, id) {
  const offered = Array.isArray(profile?.service_offered) ? profile.service_offered : [];
  const found = offered.find(s => s && typeof s['@id'] === 'string' && s['@id'].split(':').pop() === id && typeof s.endpoint === 'string');
  return found?.endpoint;
}

// The "tcp" prefix is the profile's own @id plus '#', declared in an object in its @context.
function profileContext(profile, tcProfileUrl) {
  const contexts = Array.isArray(profile['@context']) ? profile['@context'] : [profile['@context']];
  const own = contexts.find(c => c && typeof c === 'object' && typeof c.tcp === 'string');
  return own?.tcp ?? `${profile['@id'] || tcProfileUrl}#`;
}

export function buildToolProxy({ base, name, profile, tcProfileUrl, toolServices, sharedSecret }) {
  const host = new URL(base).host;
  return {
    '@context': ['http://purl.imsglobal.org/ctx/lti/v2/ToolProxy', { tcp: profileContext(profile, tcProfileUrl) }],
    '@type': 'ToolProxy',
    lti_version: 'LTI-2p0',
    tool_consumer_profile: tcProfileUrl,
    tool_profile: {
      lti_version: 'LTI-2p0',
      product_instance: {
        guid: host,
        product_info: {
          product_name: { default_value: name, key: 'tool.name' },
          description: { default_value: 'LTI development and regression testing with synthetic users.', key: 'tool.description' },
          product_version: '0.1.0',
          technical_contact: { email: 'lti-harness@example.invalid' },
          product_family: {
            code: 'lti-test-harness',
            vendor: { code: 'lti-test-harness.example', vendor_name: { default_value: 'LTI test harness', key: 'tool.vendor.name' }, website: base, contact: { email: 'lti-harness@example.invalid' } },
          },
        },
      },
      base_url_choice: [{ selector: { applies_to: ['MessageHandler'] }, default_base_url: base, secure_base_url: base }],
      resource_handler: [{
        resource_type: { code: 'harness-launch' },
        resource_name: { default_value: name, key: 'resource.name' },
        description: { default_value: 'Harness launch', key: 'resource.description' },
        icon_info: {},
        message: [{ message_type: 'basic-lti-launch-request', path: '/lti/launch', enabled_capability: [], parameter: SETTINGS_PARAMETERS.filter(p => toolServices.some(s => s.split(':').pop() === p.service)).map(({ name, variable }) => ({ name, variable })) }],
      }],
    },
    security_contract: {
      shared_secret: sharedSecret,
      tool_service: toolServices.map(service => ({ '@type': 'RestServiceProfile', service, action: /Settings$/.test(service) ? ['GET', 'PUT'] : ['POST'] })),
    },
  };
}

const redactProxy = proxy => proxy ? { ...proxy, security_contract: { ...proxy.security_contract, shared_secret: SECRET_PLACEHOLDER } } : proxy;
export const redactRegistration = ({ sharedSecret, ...r }) => ({ ...r, toolProxy: redactProxy(r.toolProxy) });

// Find the successfully registered proxy a 2.0 launch belongs to: the consumer key is the tool proxy guid.
export function launchRegistration(registrations, key) {
  return registrations.find(r => r.status === 'success' && r.guid && r.guid === key && r.sharedSecret);
}

// Settings URL for a level: an explicit override wins, otherwise the launch's own parameter.
export function settingsUrl(claims, level, override) {
  insist(Object.hasOwn(SETTINGS_LEVELS, level), 'Unknown settings level');
  const name = SETTINGS_LEVELS[level];
  const url = override || claims?.[name] || claims?.['https://purl.imsglobal.org/spec/lti/claim/custom']?.[name] || claims?.[`custom_${name}`];
  insist(typeof url === 'string' && url, `Launch did not provide ${name}; supply a URL`);
  // Moodle leaves {link_id} in the 1.3 link URL: it is the launch's resource link id.
  const link = claims?.resource_link_id ?? claims?.['https://purl.imsglobal.org/spec/lti/claim/resource_link']?.id;
  if (url.includes('{link_id}')) { insist(link !== undefined && link !== null && link !== '', 'Launch has no resource link id for {link_id}'); return url.replaceAll('{link_id}', encodeURIComponent(String(link))); }
  return url;
}

// Settings are a flat string map. Accept a JSON object, or key=value lines from the admin form.
export function parseSettings(value) {
  let obj = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('{')) { try { obj = JSON.parse(text); } catch { insist(false, 'Settings are not valid JSON'); } }
    else obj = Object.fromEntries(text.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const i = l.indexOf('='); insist(i > 0, 'Settings lines must be key=value'); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
  }
  insist(obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length <= 100, 'Settings must be an object');
  for (const [k, v] of Object.entries(obj)) insist(k.length > 0 && k.length <= 200 && typeof v === 'string' && v.length <= 2000, 'Settings keys and values must be strings');
  return obj;
}

export function lti2Registration({ base, request, registrations, replays, save, clock = Date.now }) {
  const now = () => Math.floor(clock() / 1000);
  const find = id => { const r = registrations.find(r => r.id === id); insist(r, 'Registration not found', 404); return r; };

  function create(input) {
    insist(registrations.length < 200, 'Too many registrations', 429);
    const name = input.name || 'LTI test harness';
    insist(typeof name === 'string' && name.length <= 200, 'Invalid tool name');
    const id = randomUUID();
    const r = {
      id, name, origins: parseOrigins(input.origins), toolServices: parseToolServices(input.toolServices),
      requireSignature: input.requireSignature === true || input.requireSignature === 'true' || input.requireSignature === 'on',
      createdAt: new Date(clock()).toISOString(), registrationUrl: `${base}/lti2/register/${id}`, status: 'ready',
    };
    registrations.push(r); save();
    return r;
  }
  function remove(id) {
    const i = registrations.findIndex(r => r.id === id); insist(i >= 0, 'Registration not found', 404);
    registrations.splice(i, 1); save();
  }

  // Moodle posts this form unsigned; LTI 2.0 allows signing with reg_key/reg_password.
  // If a signature is present it must be valid, fresh and unused.
  function verify(r, params, url) {
    const signed = params.oauth_signature !== undefined;
    if (!signed) { insist(!r.requireSignature, 'Registration request must be OAuth signed', 401); return false; }
    insist(params.oauth_consumer_key === params.reg_key, 'OAuth consumer key does not match reg_key', 401);
    insist(params.oauth_signature_method === 'HMAC-SHA1' && params.oauth_nonce && (!params.oauth_version || params.oauth_version === '1.0'), 'Missing OAuth fields or unsupported signature', 401);
    insist(/^\d+$/.test(params.oauth_timestamp || '') && Math.abs(now() - Number(params.oauth_timestamp)) <= 300, 'OAuth timestamp outside allowed window', 401);
    const replay = `lti2:${r.id}:${params.oauth_nonce}`;
    insist(!replays[replay], 'Replayed OAuth nonce', 401);
    insist(equal(params.oauth_signature, oauthSignature('POST', url, Object.entries(params), params.reg_password)), 'Invalid OAuth signature', 401);
    replays[replay] = clock() + 10 * 60 * 1000;
    return true;
  }

  // Returns { redirect } for the browser, or throws a status error before anything is fetched.
  async function register(id, params, url) {
    const r = find(id);
    insist(r.status === 'ready', 'Registration already used; create a new one', 410);
    for (const key of ['lti_message_type', 'lti_version', 'reg_key', 'reg_password', 'tc_profile_url', 'launch_presentation_return_url']) insist(typeof params[key] === 'string' && params[key].length, `Missing ${key}`);
    insist(params.lti_message_type === 'ToolProxyRegistrationRequest' && params.lti_version === 'LTI-2p0', 'Unsupported registration message');
    const profileUrl = webURL(params.tc_profile_url); const returnUrl = webURL(params.launch_presentation_return_url);
    const { reg_password, oauth_signature, ...captured } = params;
    const attempt = { at: new Date(clock()).toISOString(), request: captured, signed: false };
    const fail = (message, extra = {}) => {
      Object.assign(r, { status: 'failed', error: message, ...attempt, ...extra }); save();
      return { redirect: returnTo(returnUrl, { status: 'failure', lti_errormsg: message }) };
    };
    // Untrusted origins are refused outright: never fetch, never redirect.
    try {
      insist(r.origins.includes(profileUrl.origin), 'Profile URL origin is not trusted');
      insist(r.origins.includes(returnUrl.origin), 'Return URL origin is not trusted');
      attempt.signed = verify(r, params, url);
    } catch (err) {
      // Refusals do not consume the registration: unauthenticated callers must not be able to burn it.
      r.lastRefusal = { at: attempt.at, error: err.message, request: attempt.request }; save();
      throw err;
    }
    r.status = 'registering'; save();
    let profile;
    try {
      // Tool Management 4.1.1: the provider appends lti_version to the profile URL before the GET.
      const fetchUrl = new URL(profileUrl.href); fetchUrl.searchParams.set('lti_version', 'LTI-2p0');
      const got = await request(fetchUrl.href, { headers: { Accept: PROFILE_TYPE } }, r.origins);
      insist(got.status === 200, `Profile fetch returned HTTP ${got.status}`);
      try { profile = JSON.parse(got.body); } catch { insist(false, 'Profile is not valid JSON'); }
      insist(profile && typeof profile === 'object' && !Array.isArray(profile), 'Profile is not a JSON object');
      const endpoint = serviceEndpoint(profile, PROXY_SERVICE_ID);
      insist(endpoint, 'Profile does not offer the tool proxy service (tcp:ToolProxy.collection)');
      insist(r.origins.includes(webURL(endpoint).origin), 'Tool proxy service origin is not trusted');
      const sharedSecret = randomBytes(24).toString('hex');
      const toolProxy = buildToolProxy({ base, name: r.name, profile, tcProfileUrl: params.tc_profile_url, toolServices: r.toolServices, sharedSecret });
      const body = JSON.stringify(toolProxy);
      const response = await request(endpoint, { method: 'POST', headers: { Authorization: oauthHeader('POST', endpoint, params.reg_password, params.reg_key, body), 'Content-Type': TOOL_PROXY_TYPE }, body }, r.origins);
      let guid;
      try { guid = JSON.parse(response.body).tool_proxy_guid; } catch { /* body kept as-is for inspection */ }
      const ok = response.status >= 200 && response.status < 300;
      Object.assign(r, attempt, { profile, toolProxy, sharedSecret, toolProxyEndpoint: endpoint, response: { status: response.status, contentType: response.headers['content-type'] ?? null, body: response.body }, guid: guid ?? null });
      if (ok) { r.status = 'success'; delete r.error; save(); return { redirect: returnTo(returnUrl, { status: 'success' }) }; }
      // Show the platform's real answer, including 5xx bodies, rather than hiding it.
      const message = `Platform rejected the tool proxy (HTTP ${response.status}): ${response.body.replace(/\s+/g, ' ').slice(0, 300)}`;
      return fail(message, { status: 'rejected' });
    } catch (err) {
      return fail(err.message);
    }
  }
  return { create, remove, find, register, list: () => registrations };
}

function returnTo(url, params) {
  const u = new URL(url.href);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.href;
}
