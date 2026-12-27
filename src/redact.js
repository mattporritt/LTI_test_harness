// A platform's error or debug page can repeat the request it received. Before a response is shown
// or saved, this removes the credentials the harness itself sent in that request.

const PLACEHOLDER = '[redacted]';
// Names of secret values inside a request body (form or JSON).
const BODY_SECRETS = ['client_assertion', 'shared_secret', 'tp_half_shared_secret'];

function bodySecrets(body) {
  if (typeof body !== 'string' || !body) return [];
  if (body.startsWith('{')) {
    const found = [];
    try { JSON.parse(body, (key, value) => { if (BODY_SECRETS.includes(key)) found.push(value); return value; }); } catch { /* not JSON */ }
    return found;
  }
  const params = new URLSearchParams(body);
  return BODY_SECRETS.flatMap(name => params.getAll(name));
}

function headerSecrets(authorization) {
  if (!authorization) return [];
  if (authorization.startsWith('Bearer ')) return [authorization.slice(7)];
  const signature = authorization.match(/oauth_signature="([^"]*)"/)?.[1];
  return signature ? [signature, decodeURIComponent(signature)] : [authorization];
}

// Returns a function that removes this request's credentials from a string.
export function redactor(init = {}) {
  const secrets = [...headerSecrets(init.headers?.Authorization), ...bodySecrets(init.body)]
    .filter(value => typeof value === 'string' && value.length >= 8)
    // PHP's json_encode writes "/" as "\/".
    .flatMap(value => [value, value.replaceAll('/', '\\/')]);
  return text => secrets.reduce((result, secret) => result.replaceAll(secret, PLACEHOLDER), text);
}

export function redactResponse(response, init) {
  const clean = redactor(init);
  const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, name === 'set-cookie' ? PLACEHOLDER : clean(value)]));
  return { status: response.status, headers, body: clean(response.body) };
}
