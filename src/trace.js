// Records of the requests around a launch: login, authentication, keyset and token requests,
// and refused launches. They never keep a token, assertion, ID token, secret or cookie value,
// whatever REDACT_CREDENTIALS says.
import { redactResponse } from './redact.js';
import { mapStrings, scrub } from './runs.js';

export const MAX_TOKEN_ENTRIES = 50;
export const MAX_REFUSALS = 100;
export const MAX_KEYSET_REQUESTS = 50;
const MAX_VALUE = 1000;
const MAX_BODY = 4000;

// The parameters that are kept from the browser. Anything else, such as launch claims about the user, is not.
export const LOGIN_PARAMETERS = ['iss', 'client_id', 'lti_deployment_id', 'login_hint', 'lti_message_hint', 'target_link_uri'];
export const CALLBACK_PARAMETERS = ['state', 'error', 'error_description'];
export const SIGNED_PARAMETERS = ['lti_message_type', 'lti_version', 'oauth_consumer_key', 'oauth_signature_method', 'oauth_version', 'oauth_timestamp', 'oauth_nonce', 'resource_link_id'];

// A token value in JSON text, also when the text around it is not valid JSON.
const TOKEN_VALUE = /("(?:access_token|refresh_token|id_token)"\s*:\s*")(?:\\.|[^"\\])*/g;

const clip = (text, max) => text.length > max ? `${text.slice(0, max)}[truncated]` : text;

export function pick(input, names) {
  return Object.fromEntries(names.filter(name => input?.[name] !== undefined).map(name => [name, clip(String(input[name]), MAX_VALUE)]));
}

// Credentials are removed before text is cut, so a cut cannot leave part of one behind.
export function clean(value, secrets = [], max = MAX_BODY) {
  return mapStrings(scrub(mapStrings(value, text => text.replace(TOKEN_VALUE, '$1[redacted]')), secrets), text => clip(text, max));
}

export function entry(type, fields, secrets) {
  return { at: new Date().toISOString(), type, ...clean(fields, secrets) };
}

/** Status and headers of a response. The body is only kept when the exchange failed. */
export function responseFields(response, init, failed, secrets) {
  const safe = redactResponse(response, init);
  return clean({ status: safe.status, headers: safe.headers, ...(failed ? { body: safe.body } : {}) }, secrets);
}

/** Keeps every launch step and only the latest token requests. */
export function trimTrace(trace) {
  const tokens = trace.filter(e => e.type === 'token-request');
  if (tokens.length <= MAX_TOKEN_ENTRIES) return trace;
  const dropped = new Set(tokens.slice(0, -MAX_TOKEN_ENTRIES));
  return trace.filter(e => !dropped.has(e));
}
