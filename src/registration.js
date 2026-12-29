import { randomUUID } from 'node:crypto';
import { insist, webURL, SCOPE, escapeHTML as e } from './protocol.js';
import { launchURLs, contentSelectionURL, redirectFor } from './launch-paths.js';
import { customValues } from './deep-linking.js';

export const TOOL_CONFIG = 'https://purl.imsglobal.org/spec/lti-tool-configuration';
export const PLATFORM_CONFIG = 'https://purl.imsglobal.org/spec/lti-platform-configuration';
export const MAX_MESSAGES = 10;
export const FORM_MESSAGES = 4;
const MAX_PLACEMENTS = 20;
const MESSAGE_KEYS = ['type', 'placements', 'label', 'url', 'icon', 'custom'];
// Credentials a registration response may hold. They are never saved or shown.
const SECRET_KEYS = ['registration_access_token', 'access_token', 'refresh_token', 'client_secret', 'client_assertion', 'id_token'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function text(value, name, max) {
  insist(typeof value === 'string' && value.length > 0 && value.length <= max, `${name} must be a string of 1 to ${max} characters`);
  return value;
}

/** The messages an operator chose, as they are sent to the platform. Types and placement names are free text. */
export function registrationMessages(list, base, launchPaths) {
  insist(Array.isArray(list), 'messages must be an array');
  insist(list.length <= MAX_MESSAGES, `At most ${MAX_MESSAGES} messages`);
  return list.map(input => {
    insist(isObject(input), 'Each message must be an object');
    const unknown = Object.keys(input).find(key => !MESSAGE_KEYS.includes(key));
    insist(unknown === undefined, `Unknown message field: ${String(unknown).slice(0, 50)}`);
    insist(typeof input.type === 'string' && /^\S{1,200}$/.test(input.type), 'Message type is required and must not contain spaces');
    const message = { type: input.type };
    if (input.url !== undefined) { redirectFor(input.url, base, launchPaths); message.target_link_uri = input.url; }
    if (input.label !== undefined) message.label = text(input.label, 'label', 255);
    if (input.icon !== undefined) {
      text(input.icon, 'icon', 2000);
      try { webURL(input.icon); } catch { insist(false, 'icon must be an HTTP(S) URL without credentials or fragment'); }
      message.icon_uri = input.icon;
    }
    if (input.custom !== undefined) message.custom_parameters = customValues(input.custom, 'custom');
    if (input.placements !== undefined) {
      const placements = typeof input.placements === 'string' ? input.placements.split(',').map(s => s.trim()).filter(Boolean) : input.placements;
      insist(Array.isArray(placements) && placements.length <= MAX_PLACEMENTS, `placements must be a list of at most ${MAX_PLACEMENTS} names`);
      message.placements = placements.map(name => text(name, 'placement', 200));
    }
    if (input.type === 'LtiDeepLinkingRequest') message.supported_types = ['ltiResourceLink'];
    return message;
  });
}

/** Turn the create link form into API input. A blank field is not set. */
export function registrationForm(input) {
  const { messageChoice = 'default', ...rest } = input;
  insist(['default', 'chosen'].includes(messageChoice), 'Unknown message choice');
  const messages = [];
  for (let n = 1; n <= FORM_MESSAGES; n++) {
    const message = {};
    for (const key of MESSAGE_KEYS) {
      const value = rest[`message${n}_${key}`]; delete rest[`message${n}_${key}`];
      insist(value === undefined || typeof value === 'string', 'Form fields must be text');
      if (value?.trim()) message[key] = key === 'custom' ? value : value.trim();
    }
    if (Object.keys(message).length) messages.push(message);
  }
  if (messageChoice === 'chosen') return { ...rest, messages };
  // Never drop what the operator typed.
  insist(!messages.length, 'Choose "Only the messages below" to use the message fields');
  return rest;
}

/** The message fields of the create link form. */
export function registrationControls() {
  const rows = Array.from({ length: FORM_MESSAGES }, (_, i) => {
    const name = key => `message${i + 1}_${key}`;
    const input = (key, label) => `<label>${e(label)}<input name="${name(key)}"${key === 'type' ? ' list="message-types"' : ''}></label>`;
    return `<details><summary>Message ${i + 1}</summary>${input('type', 'Message type')}${input('placements', 'Placements (comma separated, optional)')}${input('label', 'Label (optional)')}${input('url', 'Target URL: a harness launch URL (optional)')}${input('icon', 'Icon URL (optional)')}<label>Custom parameters (key=value per line, optional)<textarea name="${name('custom')}"></textarea></label></details>`;
  }).join('');
  return `<label>Messages<select name="messageChoice"><option value="default">Default: deep linking in ContentArea and submission review</option><option value="chosen">Only the messages below (all blank sends none)</option></select></label>
  <datalist id="message-types"><option value="LtiDeepLinkingRequest"></option><option value="LtiSubmissionReviewRequest"></option><option value="LtiResourceLinkRequest"></option></datalist>${rows}`;
}

// Removes credentials from a response: the named fields, and every copy of their values or of the token sent.
function withoutSecrets(value, sent) {
  // Very short tokens are left, as replacing them would damage the text around them.
  const secrets = sent?.length >= 8 ? [sent] : [];
  const named = JSON.parse(JSON.stringify(value), (key, v) => {
    if (!SECRET_KEYS.includes(key)) return v;
    if (typeof v === 'string' && v.length >= 8) secrets.push(v);
    return '[redacted]';
  });
  const scrub = text => secrets.reduce((result, secret) => result.replaceAll(secret, '[redacted]'), text);
  const walk = v => typeof v === 'string' ? scrub(v)
    : Array.isArray(v) ? v.map(walk)
    : isObject(v) ? Object.fromEntries(Object.entries(v).map(([key, item]) => [scrub(key), walk(item)])) : v;
  return walk(named);
}

// What the platform said, for an error message.
function errorBody(body, sent) {
  let text = body;
  try { text = JSON.stringify(withoutSecrets(JSON.parse(body), sent)); } catch { if (sent?.length >= 8) text = body.replaceAll(sent, '[redacted]'); }
  return text.trim().slice(0, 500);
}

/** Requested messages and scopes beside what the response holds. Nothing is assumed to be granted. */
export function compareRegistration(requested, response) {
  const sent = requested[TOOL_CONFIG].messages;
  const given = response[TOOL_CONFIG]?.messages;
  const returned = (Array.isArray(given) ? given : []).filter(isObject);
  const left = new Set(returned);
  const matches = new Map();
  const take = (message, same) => {
    if (matches.has(message)) return;
    const found = [...left].find(r => r.type === message.type && same(r));
    if (found) { left.delete(found); matches.set(message, found); }
  };
  // Messages with the same URL are paired first, so a dropped message is not paired with another one's answer.
  for (const message of sent) take(message, r => (r.target_link_uri || '') === (message.target_link_uri || ''));
  for (const message of sent) take(message, () => true);
  return {
    messages: sent.map(message => {
      const found = matches.get(message);
      return {
        type: message.type, requestedUrl: message.target_link_uri ?? null, requestedPlacements: message.placements ?? null,
        returned: Boolean(found), returnedUrl: found?.target_link_uri ?? null,
        grantedPlacements: Array.isArray(found?.placements) ? found.placements : null,
      };
    }),
    unrequested: returned.filter(r => left.has(r)),
    requestedScopes: requested.scope.split(' ').filter(Boolean),
    grantedScopes: typeof response.scope === 'string' ? response.scope.split(' ').filter(Boolean) : null,
  };
}

/** The requested and granted view of a saved dynamic registration. */
export function registrationReport(platform) {
  const saved = platform.dynamicRegistration;
  const title = `${e(platform.name)} (${e(platform.clientId)})`;
  if (!saved.comparison) return `<details><summary>Requested and granted: ${title}</summary><p>Not recorded. This platform was registered before the harness saved it.</p></details>`;
  const show = value => value === null ? 'not stated' : e(value.length ? (Array.isArray(value) ? value.join(', ') : value) : 'none');
  const rows = saved.comparison.messages.map(m => `<tr><td>${e(m.type)}</td><td>${m.requestedPlacements === null ? 'not sent' : show(m.requestedPlacements)}</td><td>${m.returned ? 'returned' : '<strong>not returned</strong>'}</td><td>${m.returned ? show(m.grantedPlacements) : '-'}</td><td>${e(m.requestedUrl ?? 'not sent')}</td><td>${m.returned ? show(m.returnedUrl) : '-'}</td></tr>`).join('');
  const { unrequested, requestedScopes, grantedScopes } = saved.comparison;
  const json = value => `<pre>${e(JSON.stringify(value, null, 2))}</pre>`;
  return `<details open><summary>Requested and granted: ${title}</summary>${rows ? `<div style="overflow-x:auto"><table><thead><tr><th>Message</th><th>Placements requested</th><th>In response</th><th>Placements granted</th><th>URL requested</th><th>URL returned</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>No messages were requested.</p>'}
  ${unrequested.length ? `<p>Returned but not requested:</p>${json(unrequested)}` : ''}<p>Scopes requested: ${show(requestedScopes)}</p><p>Scopes granted: ${show(grantedScopes)}</p>
  <details><summary>Request sent</summary>${json(saved.request)}</details><details><summary>Full response (credentials removed)</summary>${json(saved.response)}</details></details>`;
}

/** The platform record without the request and response, which have their own view. */
export function platformSummary(platform) {
  if (!platform.dynamicRegistration) return platform;
  const { request, response, comparison, ...dynamicRegistration } = platform.dynamicRegistration;
  return { ...platform, dynamicRegistration };
}

export function clientMetadata(base, name = 'LTI test harness', launchPaths = { names: [], contentSelection: null }, messages) {
  const launch = `${base}/lti/launch`;
  return {
    application_type: 'web', response_types: ['id_token'], grant_types: ['implicit', 'client_credentials'],
    client_name: name, client_uri: base, initiate_login_uri: `${base}/lti/login`,
    redirect_uris: launchURLs(base, launchPaths), jwks_uri: `${base}/.well-known/jwks.json`,
    token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_signing_alg: 'RS256',
    scope: Object.values(SCOPE).join(' '),
    [TOOL_CONFIG]: {
      domain: new URL(base).host, target_link_uri: launch,
      description: 'LTI development and regression testing with synthetic users.',
      claims: ['sub', 'name', 'given_name', 'family_name', 'email'],
      messages: messages ?? [
        { type: 'LtiDeepLinkingRequest', target_link_uri: contentSelectionURL(base, launchPaths), label: 'Select harness content', placements: ['ContentArea'], supported_types: ['ltiResourceLink'] },
        { type: 'LtiSubmissionReviewRequest', target_link_uri: launch, label: 'Review harness submission' },
      ],
    },
  };
}

// Registration initiation is a capability issued by an authenticated operator.
// Keep platform-supplied tokens in bounded, expiring memory, never in captured data.
export function dynamicRegistration({ base, request, platformFields, platforms, launchPaths, save, clock = Date.now }) {
  const tickets = new Map();
  function pending(id) {
    const p = tickets.get(id);
    if (p && p.expires <= clock()) tickets.delete(id);
    insist(p && p.expires > clock(), 'Registration link expired, already used or unknown', 410);
    return p;
  }
  function issue(input) {
    for (const [id, p] of tickets) if (p.expires <= clock()) tickets.delete(id);
    insist(tickets.size < 100, 'Too many pending registrations', 429);
    insist(Array.isArray(input.origins) && input.origins.length > 0 && input.origins.length <= 20, 'Supply trusted platform origins');
    const origins = [...new Set(input.origins.map(value => {
      const u = webURL(value);
      insist(u.pathname === '/' && !u.search, 'Trusted registration origins must not contain paths or queries');
      return u.origin;
    }))];
    const name = input.name || 'LTI test harness';
    insist(typeof name === 'string' && name.length <= 200, 'Invalid tool name');
    if (input.messages !== undefined) registrationMessages(input.messages, base, launchPaths());
    const id = randomUUID(); const expires = clock() + 10 * 60 * 1000;
    tickets.set(id, { origins, name, expires, messages: structuredClone(input.messages) });
    return { url: `${base}/lti/register/${id}`, expiresAt: new Date(expires).toISOString() };
  }
  function initiate(id, params) {
    const p = pending(id);
    insist(params.getAll('openid_configuration').length === 1 && params.getAll('registration_token').length <= 1, 'Missing or duplicate registration parameters');
    const discovery = params.get('openid_configuration'); const u = webURL(discovery);
    insist(p.origins.includes(u.origin), 'Discovery origin was not approved');
    const token = params.get('registration_token') ?? '';
    insist(token.length <= 16000 && !/[\r\n]/.test(token), 'Invalid registration token');
    if (p.discovery) insist(p.discovery === discovery && p.token === token, 'Registration link already bound to another initiation');
    // Checked again, as the launch URLs may have changed since the link was made.
    const messages = p.messages === undefined ? undefined : registrationMessages(p.messages, base, launchPaths());
    p.discovery = discovery; p.token = token;
    p.metadata = clientMetadata(base, p.name, launchPaths(), messages); // What the operator confirms is what gets sent.
    return { name: p.name, discovery, origins: p.origins, metadata: p.metadata };
  }
  async function complete(id) {
    const p = pending(id);
    insist(p.discovery, 'Platform has not initiated registration');
    tickets.delete(id); // Consume before awaiting: parallel submissions cannot register twice.
    async function json(url, init = {}) {
      const r = await request(url, init, p.origins);
      const said = r.status >= 200 && r.status < 300 ? '' : errorBody(r.body, p.token);
      insist(r.status >= 200 && r.status < 300, `Dynamic registration upstream HTTP ${r.status}${said ? `: ${said}` : ''}`, 502);
      let value;
      try { value = JSON.parse(r.body); } catch { insist(false, 'Dynamic registration returned invalid JSON', 502); }
      insist(value && typeof value === 'object' && !Array.isArray(value), 'Invalid registration document', 502);
      return value;
    }
    const config = await json(p.discovery);
    const issuer = webURL(config.issuer); const discovery = webURL(p.discovery);
    const prefix = issuer.pathname.replace(/\/$/, '');
    insist(!issuer.search && discovery.origin === issuer.origin && discovery.pathname.startsWith(prefix + '/'), 'Discovery URL must be below the exact platform issuer');
    for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'registration_endpoint']) {
      insist(typeof config[key] === 'string' && p.origins.includes(webURL(config[key]).origin), `Unapproved or missing ${key}`);
    }
    for (const [key, required] of [['response_types_supported', 'id_token'], ['id_token_signing_alg_values_supported', 'RS256'], ['token_endpoint_auth_methods_supported', 'private_key_jwt']]) {
      insist(Array.isArray(config[key]) && config[key].includes(required), `Platform does not support ${required}`);
    }
    insist(config[PLATFORM_CONFIG] && typeof config[PLATFORM_CONFIG].product_family_code === 'string', 'Missing LTI platform configuration');
    const requested = p.metadata;
    const response = await json(config.registration_endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(p.token ? { Authorization: `Bearer ${p.token}` } : {}) },
      body: JSON.stringify(requested),
    });
    insist(typeof response.client_id === 'string' && response.client_id.length > 0, 'Registration response missing client_id', 502);
    const deployment = response[TOOL_CONFIG]?.deployment_id;
    insist(deployment === undefined || (typeof deployment === 'string' && deployment.length > 0), 'Invalid deployment_id in registration response', 502);
    const fields = platformFields({
      name: p.name, issuer: config.issuer, clientId: response.client_id, deploymentIds: deployment ? [deployment] : [],
      authUrl: config.authorization_endpoint, tokenUrl: config.token_endpoint, jwksUrl: config.jwks_uri, serviceOrigins: p.origins,
    }, true);
    // A known issuer and client is a platform updating the tool: change that record in place.
    let platform = platforms.find(p => p.issuer === fields.issuer && p.clientId === fields.clientId);
    const updated = Boolean(platform);
    if (updated) {
      // Origins are only added, and deployments only replaced when one is sent, so earlier launches keep working.
      Object.assign(platform, fields, {
        deploymentIds: deployment ? [deployment] : platform.deploymentIds,
        origins: [...new Set([...platform.origins, ...fields.origins])], updatedAt: new Date(clock()).toISOString(),
      });
    } else {
      platform = { id: randomUUID(), ...fields };
      platforms.push(platform);
    }
    const saved = withoutSecrets(response, p.token);
    platform.dynamicRegistration = {
      grantedScopes: typeof response.scope === 'string' ? response.scope : '', deploymentPending: !platform.deploymentIds.length,
      registeredAt: new Date(clock()).toISOString(), request: requested, response: saved, comparison: compareRegistration(requested, saved),
    };
    save();
    return { platform, requested, updated };
  }
  return { issue, initiate, complete };
}
