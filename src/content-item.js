// LTI 1.1 content selection (LTI Content-Item Message 1.0).
import { randomUUID } from 'node:crypto';
import { insist, webURL, oauthSignature } from './protocol.js';

export const SELECTION_REQUEST = 'ContentItemSelectionRequest';
export const LTI_LINK_TYPE = 'application/vnd.ims.lti.v1.ltilink';

/** Refuse a selection request that lacks what the response needs. */
export function checkSelectionRequest(input) {
  insist(typeof input.content_item_return_url === 'string' && input.content_item_return_url, 'Missing content_item_return_url');
  webURL(input.content_item_return_url);
  insist(typeof input.accept_media_types === 'string' && input.accept_media_types.trim(), 'Missing accept_media_types');
}

/** accept_media_types uses the HTTP Accept format: the most specific match decides, and q=0 excludes. */
export function acceptsMediaType(accept, type) {
  const ranges = String(accept).split(',').map(part => {
    const [range, ...params] = part.split(';').map(s => s.trim().toLowerCase());
    const q = params.find(p => p.startsWith('q='));
    return { range, q: q === undefined ? 1 : Number(q.slice(2)) };
  });
  for (const wanted of [type, `${type.split('/')[0]}/*`, '*/*']) {
    const match = ranges.find(r => r.range === wanted);
    if (match) return match.q > 0;
  }
  return false;
}

/** Build the signed ContentItemSelection form. Without a shape it returns one item, which satisfies either value of accept_multiple. */
export function selectionResponse({ request, consumer, title, content, launchURL, shape, ignoreAcceptTypes }) {
  // A raw or empty response is sent whatever the platform accepts.
  for (const type of ignoreAcceptTypes ? [] : shape?.mediaTypes ?? [LTI_LINK_TYPE]) insist(acceptsMediaType(request.accept_media_types, type), `Platform does not accept ${type}`);
  const url = request.content_item_return_url;
  insist(consumer.origins.includes(webURL(url).origin), 'Content item return origin is not registered');
  const contentItems = shape ? shape.contentItems : {
    '@context': 'http://purl.imsglobal.org/ctx/lti/v1/ContentItem',
    '@graph': [{
      '@type': 'LtiLinkItem', mediaType: LTI_LINK_TYPE, title, url: launchURL, custom: { harness_content: content },
      lineItem: {
        '@type': 'LineItem', label: 'Harness grade', reportingMethod: 'http://purl.imsglobal.org/ctx/lis/v2p1/Result#totalScore',
        assignedActivity: { activity_id: 'harness-quiz' },
        scoreConstraints: { '@type': 'NumericLimits', normalMaximum: 100, totalMaximum: 100 },
      },
    }],
  };
  const fields = {
    lti_message_type: 'ContentItemSelection', lti_version: request.lti_version, content_items: JSON.stringify(contentItems),
    ...shape?.fields,
    // data is opaque and only returned when the request had it.
    ...(request.data === undefined ? {} : { data: request.data }),
    oauth_consumer_key: consumer.key, oauth_nonce: randomUUID(), oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0', oauth_callback: 'about:blank',
  };
  // The signature covers any query string in the return URL.
  fields.oauth_signature = oauthSignature('POST', url, Object.entries(fields), consumer.secret);
  return { url, fields, contentItems };
}
