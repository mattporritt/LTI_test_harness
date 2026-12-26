import { LTI, NRPS, insist, webURL } from './protocol.js';

// Roster formats: NRPS 2.0, and the older LIS v2 container that Moodle's link endpoint offers.
export const MEMBERS_TYPES = {
  nrps: 'application/vnd.ims.lti-nrps.v2.membershipcontainer+json',
  lis: 'application/vnd.ims.lis.v2.membershipcontainer+json',
};

// Empty strings come from blank form fields and mean the option is not set.
function option(input, name, max = 200) {
  const value = input[name];
  if (value === undefined || value === null || value === '') return undefined;
  insist(['string', 'number'].includes(typeof value) && String(value).length <= max, `Invalid ${name}`);
  return String(value);
}

function advertisedURL(l, source) {
  if (l.version === '1.1') {
    return source === 'link' ? l.claims.custom_link_memberships_url
      : l.claims.custom_context_memberships_v2_url || l.claims.custom_context_memberships_url;
  }
  return source === 'link' ? l.claims[LTI + 'custom']?.link_memberships_url
    : l.claims[NRPS + 'namesroleservice']?.context_memberships_url;
}

// Works out which roster URL to read, with which Accept header, from the launch and the caller's options.
export function membersRequest(l, input) {
  const source = option(input, 'source') ?? 'context';
  insist(['context', 'link'].includes(source), 'source must be context or link');
  const format = option(input, 'format') ?? (source === 'link' ? 'lis' : 'nrps');
  insist(Object.hasOwn(MEMBERS_TYPES, format), 'format must be nrps or lis');

  const advertised = advertisedURL(l, source);
  let url = option(input, 'membershipsUrl', 2000) ?? advertised;
  insist(typeof url === 'string' && url, source === 'link'
    ? 'Launch has no link_memberships_url custom parameter; add link_memberships_url=$LtiLink.memberships.url to the tool or supply membershipsUrl'
    : 'Service was not advertised in this launch');
  insist(!url.startsWith('$'), 'Platform did not substitute the memberships URL variable');
  if (url.includes('{link_id}')) {
    // Moodle leaves {link_id} in the LTI 1.3 URL: it is the launch's resource link id.
    const link = l.claims.resource_link_id ?? l.claims[LTI + 'resource_link']?.id;
    insist(link !== undefined && link !== null && link !== '', 'Launch has no resource link id for {link_id}');
    url = url.replaceAll('{link_id}', encodeURIComponent(String(link)));
  }

  const query = new URLSearchParams();
  for (const name of ['role', 'limit', 'rlid']) {
    const value = option(input, name);
    if (value !== undefined) query.set(name, value);
  }
  insist(!query.has('limit') || /^[1-9]\d{0,8}$/.test(query.get('limit')), 'limit must be a positive whole number');
  const pageUrl = option(input, 'pageUrl', 2000);
  insist(!pageUrl || !query.size, 'pageUrl already carries its query; do not combine it with role, limit or rlid');
  // Without options the advertised URL is used exactly as sent.
  if (query.size) {
    webURL(url);
    url += (url.includes('?') ? '&' : '?') + query;
  }
  return { url, pageUrl, accept: MEMBERS_TYPES[format], advertisedUrl: advertised ?? null };
}
