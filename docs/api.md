# Automation API

Set `Authorization: Bearer <HARNESS_TOKEN>` and `Accept: application/json` on every
`/api/*` request. Request bodies are JSON objects. Errors use the appropriate HTTP
status and `{"error":"message"}`. Browser session forms are available separately.
No CORS headers are enabled. `GET /health`, `GET /registration`, and the public
JWKS endpoint are unauthenticated.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/platforms` | Registered LTI 1.3 platforms |
| POST | `/api/platforms` | Register platform (201); duplicate issuer/client is 409 |
| POST | `/api/platforms/{id}` | [Edit a platform](#edit-a-registration); 404 if unknown |
| GET | `/api/consumers` | LTI 1.1 consumers, shared secrets omitted |
| POST | `/api/consumers` | Register consumer (201), secret redacted in response |
| POST | `/api/consumers/{id}` | [Edit a consumer](#edit-a-registration), secret redacted; 404 if unknown |
| GET | `/api/launches` | Launches, claims, saved line item URL, action histories, [request trace](#request-trace) |
| GET | `/api/launches/{id}` | One captured launch |
| POST | `/api/launches/{id}/actions` | Execute an action |
| DELETE | `/api/launches` | Clear launches, refused launches and keyset requests, preserving keys and registrations |
| GET | `/api/refused-launches` | [Refused logins and launches](#refused-launches) with their reasons |
| GET | `/api/keyset-requests` | [Downloads of the harness keyset](#request-trace) by platforms |

## Platform mode

Platform (consumer) mode has its own tool registry and launch endpoints under
`/api/platform`. See [platform mode](platform-mode.md) for the full guide.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/platform` | Issuer, authentication, keyset and token URLs to give a tool |
| GET | `/api/platform/tools` | Registered tools |
| POST | `/api/platform/tools` | Register a tool (201); duplicate client ID is 409 |
| DELETE | `/api/platform/tools/{id}` | Remove a tool and its launches |
| GET | `/api/platform/launches` | Platform launches with status and issued claims |
| POST | `/api/platform/launches` | Create a launch (201); returns its `launchUrl` |
| GET | `/api/platform/launches/{id}` | One platform launch |
| DELETE | `/api/platform/launches` | Clear platform launches |

## Dynamic registration

`POST /api/registration-links` accepts `{ "name": "Tool name", "origins": ["https://lms.example.test"] }`
and returns a one-use `{url, expiresAt}` (201). It requires management authentication.
Use that URL in the platform registration UI; see the [complete protocol and
automation guide](dynamic-registration.md). `/registration` is still manual-endpoint
JSON, not the dynamic initiation URL.

### Choose messages and placements

Add `messages` to ask for something other than the default:

```json
{"origins":["https://lms.example.test"],"messages":[
  {"type":"LtiDeepLinkingRequest","placements":["ContentArea","RichTextEditor"],"label":"Pick",
   "url":"https://tool.example/lti/launch/select","icon":"https://tool.example/icon.png",
   "custom":{"area":"editor"}},
  {"type":"LtiResourceLinkRequest","placements":["https://vendor.example/placement/menu"]}
]}
```

Without `messages`, the harness sends deep linking in `ContentArea` and submission
review. `[]` sends no messages. Up to 10 messages.

| Field | Sent as | Notes |
| --- | --- | --- |
| `type` | `type` | Required. Any name without spaces, including platform types |
| `placements` | `placements` | List or comma separated string. Up to 20 names, any text. Left out if not given |
| `url` | `target_link_uri` | A harness [launch URL](#launch-urls), with any query. Left out if not given |
| `label` | `label` | Up to 255 characters |
| `icon` | `icon_uri` | HTTP(S) URL. The harness does not serve icons |
| `custom` | `custom_parameters` | Object of strings, or `key=value` lines |

A deep linking message also sends `supported_types: ["ltiResourceLink"]`. Unknown
fields and bad values are 400. The harness only accepts launches of resource link,
deep linking and submission review messages.

After registration, the platform in `GET /api/platforms` has these in
`dynamicRegistration`:

| Field | Meaning |
| --- | --- |
| `request` | The metadata sent |
| `response` | The whole response. Tokens and client secrets are `[redacted]` |
| `comparison.messages` | Per requested message: `type`, `requestedUrl`, `requestedPlacements`, `returned`, `returnedUrl`, `grantedPlacements` |
| `comparison.unrequested` | Messages in the response that were not requested |
| `comparison.requestedScopes`, `comparison.grantedScopes` | Scope lists |

`null` means not sent or not stated. `grantedPlacements: null` does not mean the
placement was granted or refused. Look in the platform to find out. Messages are
matched by type, then URL. Platforms registered earlier have no `request`,
`response` or `comparison`.

`POST /api/platforms/{id}/deployments` accepts `{ "deploymentIds": ["actual-id"] }`
and returns the saved platform (200). It requires management authentication and
replaces its deployment list. Use it when a dynamic response omitted deployment_id.
The returned platform has `dynamicRegistration.deploymentPending` until completed.

## LTI 2.0 tool proxy registration

The harness acts as the tool provider for Moodle's *Manage external tool registrations*.
After registration it also accepts LTI 2.0 launches and acts as a Tool Settings client
(see [Launches and Tool Settings](#lti-20-launches-and-tool-settings)). Not covered:
re-registration and other 2.0 services.

Management API (bearer or Basic auth; secrets redacted like `/api/consumers`):

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/lti2/registrations` | Create `{name, origins, toolServices?, requireSignature?}`; returns `registrationUrl` (201) |
| GET | `/api/lti2/registrations` | List registrations |
| GET | `/api/lti2/registrations/{id}` | Read one, including the captured request, fetched profile, tool proxy sent and platform response |
| DELETE | `/api/lti2/registrations/{id}` | Delete |

`origins` are the trusted Moodle origins: the profile URL, the tool proxy service URL
and the return URL must all be on one of them. `toolServices` is the list sent in
`security_contract.tool_service`; default `["tcp:ToolProxy.collection"]`, which Moodle
accepts. Any ids may be supplied, e.g. `["tcp:NoSuchService"]`, to reproduce MDL-90477.

Paste `registrationUrl` (`/lti2/register/{id}`, public, single use) as the Registration
URL of a Moodle registration and click Register. The harness then: checks origins and
OAuth (below), GETs `tc_profile_url` with `Accept: application/vnd.ims.lti.v2.toolconsumerprofile+json`
(the profile's response media type; the spec does not mandate an Accept header, but Moodle answers 400 to anything but this exact lowercase value) and `lti_version=LTI-2p0` appended to the URL as the spec directs, finds `tcp:ToolProxy.collection` in `service_offered`,
POSTs the tool proxy (`application/vnd.ims.lti.v2.toolproxy+json`, signed with
`reg_key`/`reg_password`), stores the result and redirects the browser to the return URL
with `status=success`, or `status=failure&lti_errormsg=...`. Registration `status` is
`success`, `rejected` (non-2xx from the platform: the response `status` and `body` are
kept, so a 500 TypeError is visible), or `failed` (profile or network problem).

Authentication: real Moodle posts the registration form **unsigned**, so unsigned
requests are accepted unless `requireSignature` is true. A request carrying
`oauth_signature` must be valid (key = `reg_key`, secret = `reg_password`), within 5
minutes, with an unused nonce, otherwise 401. Requests naming an untrusted profile or
return origin get 400 and nothing is fetched. These refusals do not consume the
registration (they are recorded as `lastRefusal`).

### LTI 2.0 launches and Tool Settings

**Launch.** A successfully registered proxy can be launched. `POST /lti/launch` with
`lti_version=LTI-2p0`, `lti_message_type=basic-lti-launch-request`, `resource_link_id`, and
`oauth_consumer_key` equal to the registration's `guid` (the tool proxy guid) is verified exactly like
an LTI 1.1 launch (HMAC-SHA1 over the form, fresh timestamp, one-use nonce) using the proxy's shared
secret. The launch is recorded with `version: "2.0"` and `registrationId`. Unknown guids, proxies that
did not register successfully, bad signatures and replays are refused with 400.

**Tool Settings client.** `POST /api/launches/{id}/actions` (or the form in the launch inspector) for 1.3 and
2.0 resource launches:

| Field | Meaning |
| --- | --- |
| `action` | `settings-get` or `settings-put` |
| `level` | `system` (default), `context` or `link`; the URL is read from `system_setting_url`, `context_setting_url` or `link_setting_url` in the launch (2.0 parameters, or the 1.3 custom claim) |
| `settingsUrl` | Optional URL override (the origin must be trusted) |
| `format` | `simple` (default, `application/vnd.ims.lti.v2.toolsettings.simple+json`) or `full` (JSON-LD graph, `application/vnd.ims.lti.v2.toolsettings+json`) |
| `settings` | For `settings-put`: a JSON object, or `key=value` lines, of string values |

For a 2.0 launch the request is OAuth 1.0 signed (with body hash) using the tool proxy guid and shared
secret; the proxy must have requested the settings services in `toolServices`
(Moodle ids `tcp:ToolProxySettings`, `tcp:ToolProxyBindingSettings`, `tcp:LtiLinkSettings`). For each of those the
proxy also asks, through its launch message `parameter` list, for the matching `system_setting_url`,
`context_setting_url` or `link_setting_url` (variables such as `ToolProxy.custom.url`); Moodle sends nothing
unless asked. A literal `{link_id}` in a URL is replaced by the launch's resource link id. For a 1.3 launch the
harness requests a client-credentials token with scope
`https://purl.imsglobal.org/spec/lti-ts/scope/toolsetting`. That second path needs no tool proxy, and is how
a tool with no proxy reaches Moodle's Tool Settings service (MDL-90476); the registered 2.0 flow is not
required for it. The result is `{status, contentType, response, url, level, method, success}`; the platform's
own status (for example 401 or 404) is reported, not hidden.


## Register (manual)

```sh
export TOOL_URL=http://localhost:8080
export HARNESS_TOKEN=your-test-token
curl --fail-with-body "$TOOL_URL/api/platforms" \
  -H "Authorization: Bearer $HARNESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Test LMS","issuer":"https://lms.example.test",
       "clientId":"123","deploymentIds":["1"],
       "authUrl":"https://lms.example.test/auth",
       "tokenUrl":"https://lms.example.test/token",
       "jwksUrl":"https://lms.example.test/certs",
       "serviceOrigins":[]}'
```

Issuer/client/deployment IDs are exact strings, not numeric IDs. All URLs must be
absolute HTTP(S) URLs. Origins from issuer/auth/token/JWKS URLs are trusted by
registration; `serviceOrigins` adds other explicitly trusted service/return origins.
Never derive the issuer from the token without an existing trusted registration.

For LTI 1.1:

```json
{"name":"Legacy platform","key":"test-key","secret":"test-secret","serviceOrigins":["https://lms.example.test"]}
```

POST this object to `/api/consumers` and configure the same key and secret on the
platform. The launch URL is `/lti/launch` for both versions, or one of the
[launch URLs](#launch-urls) you add.

## Launch URLs

Launches are accepted at `/lti/launch` and at `/lti/launch/{name}` for each name you
add. All of them behave the same. These routes need management authentication. The
admin page has the same settings under **Launch URLs**.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/launch-paths` | `names`, `contentSelection`, `launchUrls` and `contentSelectionUrl` |
| PUT | `/api/launch-paths` | Change `names`, `contentSelection` or both; returns the same |

```json
{"names":["reading","quiz","select"],"contentSelection":"select"}
```

| Field | Notes |
| --- | --- |
| `names` | Array or comma separated string. Replaces the list. Up to 10, each 1 to 50 letters, digits, `_` or `-`. Names are case sensitive |
| `contentSelection` | One of the names, or `null` or `""` for `/lti/launch`. To remove the name in use, change this in the same request |

A field that is not sent keeps its value. A bad value is 400 and changes nothing.

Every launch URL takes any query string. For LTI 1.3, `target_link_uri` must be a
launch URL, with or without a query, of at most 2000 characters and without a
fragment. Anything else is `Unregistered target_link_uri`. The harness sends the URL
without its query as `redirect_uri`, the launch must be posted there, and the
`target_link_uri` claim must match the whole URL.

Each new launch has `launch`: `url` (the whole URL used), `name` (`null` for
`/lti/launch`) and `query` (without the `?`). Launches saved earlier do not have it,
and run exports do not include it.

`contentSelection` is the content selection URL given by `/registration` and dynamic
registration. A Deep Linking or content selection request is accepted on any launch
URL. The items the harness returns still use `/lti/launch` unless you set `url`.
Their submission review URL is also `/lti/launch` unless you set
`submissionReview.url`.

The platform must know the URLs. `/registration` and dynamic registration list all
of them as redirect URIs. After you add a name, add its URL to the tool's redirect
URIs in the platform, or [update the registration](dynamic-registration.md#update-an-existing-tool).

LTI 1.1 and 2.0 signatures include the query string as OAuth 1.0 says
([RFC 5849](https://www.rfc-editor.org/rfc/rfc5849) section 3.4.1.3.1). A parameter
sent in both the URL and the form counts twice. Moodle leaves URL parameters out of
the form, so its launches with a query are accepted.

## Edit a registration

`POST /api/platforms/{id}` changes a saved LTI 1.3 platform. `{id}` is the harness
record `id` from `/api/platforms`, not the client ID. Send only what changes:

```json
{"authUrl":"https://lms.example.test/ltix/auth.php","tokenUrl":"https://lms.example.test/ltix/token.php","jwksUrl":"https://lms.example.test/ltix/certs.php"}
```

| Field | Notes |
| --- | --- |
| `name`, `authUrl`, `tokenUrl`, `jwksUrl` | Kept if not sent |
| `deploymentIds` | Array or comma separated string. Replaces the list |
| `serviceOrigins` | Array or comma separated string. Replaces the trusted origins. The issuer and URL origins are always trusted. If not sent, every trusted origin is kept |
| `issuer`, `clientId` | Optional, and must match the saved values |

The result is 200 with the saved platform. A changed issuer or client ID, an unknown
field or a bad value is 400 and changes nothing.

`POST /api/consumers/{id}` changes an LTI 1.1 consumer. Fields are `name`, `secret`
and `serviceOrigins`. A missing or blank `secret` keeps the current one. `key` is
optional and must match. `serviceOrigins` replaces the list.

Editing does not change the harness keys, stored launches or the service URLs in
them. Later actions on an old launch use the new token URL or secret, and the old
service URL. If you remove that URL's origin, the action is refused. The admin page
has an edit form for each platform and consumer.

Dynamic registration also updates a platform. See
[the guide](dynamic-registration.md#update-an-existing-tool). Manual registration of
a known issuer and client ID is still 409.

## Actions

```sh
curl --fail-with-body "$TOOL_URL/api/launches/$LAUNCH_ID/actions" \
  -H "Authorization: Bearer $HARNESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"action":"score","scoreGiven":85}'
```

| `action` | Additional input | Behaviour |
| --- | --- | --- |
| `answer` | `answer` | Store local quiz result; no grade passback |
| `deep-link` | `content`: `echo` or `quiz`, optional `title`, `type`, `ignoreAcceptTypes`; or optional `items`, `msg`, `errormsg`, `rawContentItems` | Select content. LTI 1.3 returns `{url, JWT, claims}` and LTI 1.1 returns `{url, fields, contentItems}`, for a form POST to the platform. See [Response shapes](#response-shapes) and [LTI 1.1 content selection](#lti-11-content-selection) |
| `lineitems` | Optional `resourceLinkId`, `resourceId`, `tag`, `limit`, `pageUrl` | GET advertised AGS collection. See [Line items](#line-items) |
| `create-lineitem` | Optional `label`, `resourceLinkId` (string or `null`), `resourceId`, `tag` | POST 100-point line item with review support, save returned `id` |
| `lineitem` | Optional `lineitemUrl` | GET one line item |
| `update-lineitem` | Optional `lineitemUrl`, `label`, `scoreMaximum`, `resourceId`, `tag`, `omitFields` | Read, change and PUT one line item, then read it again |
| `delete-lineitem` | Optional `lineitemUrl` | DELETE one line item |
| `score` | `scoreGiven` >=0, optional `userId`, `scoreMaximum`, progress states, timestamp, `lineitemUrl` | POST an AGS score/status update for `userId`, or the launching subject |
| `results` | Optional `lineitemUrl`, `pageUrl` | GET AGS results |
| `members` | Optional `source`, `format`, `role`, `limit`, `rlid`, `membershipsUrl`, `pageUrl` | LTI 1.3 and 1.1. GET a context or link roster. See [Memberships](#memberships) |
| `outcome` | `scoreGiven` 0–100 | LTI 1.1 Basic Outcomes `replaceResult`, normalized to 0–1 |
| `pox-message` | `messageType` (XML element name), optional `messageBody` (element content), optional `serviceUrl` | LTI 1.1 only. Sends a signed POX message of any type to `lis_outcome_service_url` (or a trusted `serviceUrl`), for example to reach a platform's message-handler plugins. Returns `status`, `headers`, `body`, `success`, `clean`, `problems`, and the POX `codeMajor` and `description` when the response has them |

`pox-message` results report `clean:false`, with reasons in `problems`, when the response body is not
empty or a POX envelope response, contains HTML, or contains PHP/Moodle debugging text. Use it with the
platform's debug display on. Note that a platform may already suppress debug display on its service endpoints (Moodle's `service.php` does), so also assert `codeMajor`: a platform error such as a missing class is still a clean POX response with `codeMajor: failure`. The smoke script fails on `failure` unless `ALLOW_FAILURE=true`.
`_smoke_test/moodle-message-handler.js` runs it against a selected LTI 1.1 launch
(`HARNESS_URL`, `HARNESS_TOKEN`, `LEGACY_LAUNCH_ID`, optional `MESSAGE_TYPE`).

AGS and membership results contain `request`, `response` and `success`. A platform service
403 is an executed test with `success:false`, while token acquisition failure or
refused redirects return an API error. **Assert `success` as well as HTTP status.**
Headers include pagination `Link` values. Pass the chosen next URL as `pageUrl`
for a read action; it must belong to a registered origin. Pagination is deliberately
not followed automatically, so tests can assert individual responses.

All AGS actions (the line item actions, `score` and `results`) also take an optional `scope`. See
[Token scope override](#token-scope-override).

`lineitemUrl` overrides the created line item URL or the launch's advertised line
item, in that order. Score/results suffixes are appended to its path while preserving
query parameters. Captured line item URLs are never relocated. An explicit override
must belong to a trusted platform origin.

Submission-review launches preserve the reviewer's `sub` and the learner's
`for_user.user_id`. Review is read-only: only `members`, `lineitems`, `lineitem` and `results` are allowed and other actions return 403, avoiding accidental
grades for the reviewing teacher. Local learner answers are matched by platform
deployment and resource link (or line item for standalone review).

LTI callback errors return 400. State is consumed on the first callback, including
invalid ones; start a new login after a failed launch. API polling should identify
its own launch by context/resource/user or a unique custom claim. Use isolated
harness volumes per parallel CI job to avoid test data collisions.

## LTI 1.1 content selection

The harness accepts a `ContentItemSelectionRequest` ([Content-Item
1.0](https://www.imsglobal.org/specs/lticiv1p0/specification)) on `POST /lti/launch`
from a registered LTI 1.1 consumer. It checks the signature, timestamp and nonce
like a launch. `content_item_return_url` and `accept_media_types` are required.
`resource_link_id` is not. The request is recorded as a launch with `version: "1.1"`
and `messageType: "ContentItemSelectionRequest"`.

The only action on this launch is `deep-link`, also shown as the content picker in
`/session/{id}`. It returns:

| Field | Value |
| --- | --- |
| `url` | The `content_item_return_url`, unchanged |
| `fields` | The `ContentItemSelection` form fields, signed with the consumer secret (OAuth 1.0 HMAC-SHA1) |
| `contentItems` | The content item graph sent as `fields.content_items` |

POST all of `fields` as a form to `url`, from the browser that has the platform
session. A platform may refuse an old `oauth_timestamp`, so send it within five
minutes. `data` is returned only when the request had it. The action history keeps
`url` and `contentItems`, not the signed fields.

With only `content` and `title`, one `LtiLinkItem` is returned (see [content types](#content-types) for the others). It has the title,
the launch URL, the custom parameter `harness_content` and a 100 point line item.
Other shapes are described in [Response shapes](#response-shapes). The action is
refused when `accept_media_types` excludes the media type of an item (wildcards and
`q=0` apply) and `ignoreAcceptTypes` is not set, or when the return URL's origin is
not in the consumer's `serviceOrigins`.

`ContentItemUpdateRequest` and LTI 2.0 content selection are not supported.

## Response shapes

These options work on LTI 1.3 Deep Linking launches and LTI 1.1 content selection.
Without them, `deep-link` returns one item as before.

```json
{"action":"deep-link","msg":"Two added","items":[
  {"title":"Quiz","content":"quiz","custom":{"level":"2"},
   "lineItem":{"scoreMaximum":20,"label":"Quiz grade","resourceId":"quiz-2","tag":"grade",
               "submissionReview":{}}},
  {"title":"Reading","lineItem":false}
]}
```

| Field | Behaviour |
| --- | --- |
| `items` | Up to 20 items. `[]` is an empty selection. More than one needs the platform to send `accept_multiple` |
| `msg` | Message for the user, for example when cancelling. LTI 1.1 sends `lti_msg` |
| `errormsg` | Error message. LTI 1.1 sends `lti_errormsg` |
| `rawContentItems` | Test option for invalid responses. See below |

`msg` or `errormsg` without `items` sends no items. With any of these four fields,
set `type`, `content` and `title` on each item, not on the action.

### Content types

`type` is `ltiResourceLink` (the default), `link`, `html`, `image` or `file`. It goes
on each item, or on the action for a single item:

```json
{"action":"deep-link","type":"html","title":"Fragment"}
```

The platform lists what it takes in `accept_types`. An item of another type is
refused. A `file` item with a `mediaType` must also match `accept_media_types`, when
the platform sends it. For a refusal test, add `"ignoreAcceptTypes": true` to the
action: the types are then sent anyway. It does not lift `accept_multiple` or the
trusted return origin. In the inspector, tick **Offer and send types this platform
does not accept** to choose them.

Fields for each type, all optional. Unknown fields are refused.

| Item field | `link` | `html` | `image` | `file` | Default and notes |
| --- | --- | --- | --- | --- | --- |
| `title` | yes | yes | yes | yes | `Harness link`, `Harness html` and so on. `""` leaves it out |
| `text` | yes | yes | yes | yes | none |
| `url` | yes | no | yes | yes | Harness home page, `/content/sample.png` or `/content/sample.txt` |
| `html` | no | yes | no | no | A short sample fragment |
| `icon`, `thumbnail` | yes | no | yes | yes | URL, or `{url, width, height}` |
| `embed` | yes | no | no | no | `{html}` |
| `window` | yes | no | no | no | `{targetName, width, height, windowFeatures}` |
| `iframe` | yes | no | no | no | `{src, width, height}`. `src` defaults to the item URL |
| `width`, `height` | no | no | yes | no | Positive whole numbers |
| `mediaType` | no | no | no | yes | `text/plain` for the sample file |
| `expiresAt` | no | no | no | yes | ISO 8601 date and time with a zone |

`link`, `image`, `file` and `html` need their URL or HTML. To send one without it,
use `rawContentItems`.

The harness serves the sample image and file without authentication.

### Resource link items

A `ltiResourceLink` item takes these optional fields.

| Item field | Default | Notes |
| --- | --- | --- |
| `content` | `echo` | `echo` or `quiz`, sent as custom `harness_content` |
| `title` | `Harness activity` | `""` leaves it out |
| `text` | none | |
| `url` | Harness launch URL | HTTP(S). `""` leaves it out |
| `custom` | none | Object of strings, or `key=value` lines. Added to `harness_content` |
| `icon` | none | URL, or `{url, width, height}` |
| `window` | none | `{targetName, width, height, windowFeatures}` |
| `iframe` | none | `{width, height}` |
| `lineItem` | Harness grade, 100 points, with submission review | `false` for no grade item, or an object |

A `lineItem` object takes `scoreMaximum` (default 100), `label`, `resourceId`,
`tag` and `submissionReview`. Only the fields you give are sent.
`submissionReview` is `{url, label, custom}`. Its URL and label default to the
harness launch URL and `Review harness submission`. `"url": ""` leaves the URL out.

If the platform sends `accept_lineitem: false`, every line item is left out.

For LTI 1.1 each item is a Content-Item 1.0 item:

| `type` | Content-Item `@type` | `mediaType`, checked against `accept_media_types` |
| --- | --- | --- |
| `ltiResourceLink` | `LtiLinkItem` | `application/vnd.ims.lti.v1.ltilink` |
| `link` | `ContentItem` | `text/html` |
| `html` | `ContentItem`, the HTML in `text` | `text/html` |
| `image` | `ContentItem` | From the URL's extension, or `image/png` |
| `file` | `FileItem` | `mediaType`, or `application/octet-stream` |

- `embed` and `iframe.src` are refused. So is `html` together with `text`.
- `width` and `height` of an image become `placementAdvice`.

- `window` or `iframe` becomes `placementAdvice`. Use only one of them.
  `windowFeatures` is refused.
- `resourceId` is sent as `lineItem.assignedActivity.activityId`.
- `tag` and `submissionReview` are not part of Content-Item 1.0. They are sent
  on the line item because Moodle reads them.
- The single item call without `items` still sends `assignedActivity.activity_id`,
  as it did before.

`rawContentItems` replaces the content items with any JSON value, without checks:
the `content_items` claim in LTI 1.3, or the whole `content_items` parameter in
LTI 1.1. It cannot be combined with `items`. The response is still signed and the
return origin must still be trusted.

## Launch context

The launch inspector starts with a **Launch context** table: the course, the
activity (or that there is none), presentation, roles, what the platform accepts and
the custom parameters. LTI has no claim for the placement that was used. To tell
placements apart, give each one its own custom parameter.

A selection that was started from a course has no activity. When it advertises
AGS or NRPS, the inspector shows the platform service forms on it too.

## Line items

The URL for `lineitem`, `update-lineitem` and `delete-lineitem` is `lineitemUrl`, then the line item
created in this session, then the one the launch advertised. It is used exactly as given. A platform
may leave the single line item out of the launch when the link has several line items. Delete does not
clear the saved URL, so a later read shows the platform's answer for a deleted item.

**Filters.** `resourceLinkId`, `resourceId`, `tag` and `limit` are added to the advertised collection
URL as `resource_link_id`, `resource_id`, `tag` and `limit`. Empty values are ignored. They cannot be
combined with `pageUrl`.

**Create.** `resourceId` defaults to `harness-quiz` and `tag` to `harness`. Send an empty string to
leave the field out.

**Update.** AGS replaces the whole line item on PUT. The harness reads the item, changes only the
fields you supply (`label`, `scoreMaximum`, `resourceId`, `tag`), sends everything else back as it was
returned, then reads it again. It refuses `id` and `resourceLinkId`. The result has `before`,
`request` (what was sent), `response`, `after` and `success`. Compare `after`, not `response`: a
platform may echo the request. If the first read fails, nothing is sent and the result has
`stage: "before"`. In the UI form a blank field keeps the current value. Use the API to set an empty
`resourceId` or `tag`.

**Incomplete definitions.** `omitFields` (a list, or comma separated names) removes fields from the PUT
body. It is off by default. The spec does not say what a platform does with an omitted field, so the
result has `observation` (each omitted field before and after) and no `success`. Check
`response.status`. `id` and `resourceLinkId` cannot be omitted.

**Score another user.** `userId` is the platform's LTI user id. The default is the launching user.

## Token scope override

`scope` (space separated scope URIs) replaces the scope requested for the service call, and skips the
harness's check that the launch advertised it. Use it to see how a platform refuses a call. The result
has `success: false` and the platform's status and body. If the token endpoint refuses the scope, the
response has `stage: "token"` and the service is not called. `request.scope` is what was requested and
`request.tokenScope` what was granted. For `update-lineitem` only the PUT uses the override, so the
reads before and after still work.

## Memberships

```json
{"action":"members","source":"link","role":"Learner","limit":1}
```

All options are optional. With none, the harness reads the context roster in NRPS 2.0 format.

| Option | Values | Behaviour |
| --- | --- | --- |
| `source` | `context` (default) or `link` | Which roster to read |
| `format` | `nrps` or `lis` | `nrps` sends `application/vnd.ims.lti-nrps.v2.membershipcontainer+json`. `lis` sends `application/vnd.ims.lis.v2.membershipcontainer+json`. Default is `nrps` for context and `lis` for link |
| `role` | Role name or full URI | Added to the query as sent |
| `limit` | Positive whole number | Page size. The platform may treat it as a hint |
| `rlid` | Resource link id | Added to the query as typed, so you can test unknown values |
| `membershipsUrl` | URL on a registered origin | Replaces the advertised URL |
| `pageUrl` | Next page URL on a registered origin | Read exactly as given. Cannot be combined with `role`, `limit` or `rlid`. Pass the same `source` or `format` so the Accept header matches |

Where the URL comes from:

| Roster | LTI 1.3 | LTI 1.1 |
| --- | --- | --- |
| Context | `context_memberships_url` in the NRPS claim | `custom_context_memberships_v2_url`, else `custom_context_memberships_url` |
| Link | Custom claim `link_memberships_url` | `custom_link_memberships_url` |

For link rosters, give the tool the custom parameter
`link_memberships_url=$LtiLink.memberships.url`. If the URL still contains
`{link_id}`, the harness fills it with the launch's resource link id.

LTI 1.3 requests use a bearer token with the membership scope. LTI 1.1 requests
are signed with the consumer secret (OAuth 1.0 HMAC-SHA1 with a body hash). The
platform origin must be listed in the consumer's `serviceOrigins`.

The result's `request` has `method`, `url`, `accept`, `advertisedUrl` and, for
LTI 1.3, `scope`. A platform refusal is returned with `success:false`. The next
page is in the `Link` response header (NRPS) or in `nextPage` in the body (some
LIS v2 platforms). A platform may not keep `role` in that URL.

## Runs and comparison

A run is a named set of launches. See [comparing runs](compare.md) for the steps.
These routes need management authentication.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/run` | `{"run":name}`, the active run, or `null` |
| PUT | `/api/run` | `{"run":name}` sets the active run. `null` or `""` stops labelling |
| PUT | `/api/launches/{id}/label` | `run`, `scenario` or both. A field not sent is kept. `null` or `""` clears it |
| GET | `/api/runs` | Each run with its launch count, scenarios and launches without one |
| GET | `/api/runs/{name}` | The run export (404 if the run has no launches) |
| POST | `/api/runs/compare` | Compare two runs |

Names are 1 to 100 letters, digits, spaces or `_ . : -`, starting with a letter or
digit. New launches get the active run. Platform mode launches are not included.

A launch's scenario is its label, else the custom parameter `harness_scenario`.

### Export

```json
{"format":"lti-harness-run","formatVersion":1,"run":"main","exportedAt":"...",
 "toolOrigin":"https://tool.example","platformOrigins":["https://lms.example"],
 "launches":[{"scenario":"student","createdAt":"...","version":"1.3",
   "messageType":"LtiResourceLinkRequest","claims":{},"warnings":[],"actions":[]}]}
```

`actions` is the launch's action history: each service request and response, or
`error` for a call that failed outright. Access tokens, client assertions, shared
secrets, OAuth signatures and cookies are removed, also when
`REDACT_CREDENTIALS=false`. Claims and responses are otherwise complete, so an
export holds the names and email addresses the platform sent.

### Compare

```json
{"reference":"main","candidate":"branch","map":["/ltix/=/mod/lti/"],"ignore":[],"strictIds":false}
```

`reference` and `candidate` are each a run name or an export object. The request
may be up to 16 MiB. A reverse proxy may set a lower limit.

| Field | Behaviour |
| --- | --- |
| `map` | `FROM=TO` text replacements for the candidate, as a list or one per line |
| `ignore` | Regular expressions. Differences with a matching path are only counted |
| `strictIds` | `true` compares ids exactly |
| `defaultIgnores` | `false` also reports the platform version claims |

The result is `{equal, scenarios, ignored, differences}`. A difference has `kind`
(`changed`, `only-reference`, `only-candidate` or `unlabelled`), `path` and the
`reference` and `candidate` values.

### Action history

`outcome`, `pox-message`, `settings-get` and `settings-put` results now include the
`request` that was sent. A service call that fails outright (token refused,
redirect, network error) is kept in the history as
`{"action":...,"error":{"status":...,"message":...}}`. Input that the harness refuses
is not recorded.

## Request trace

Each launch has a `trace` list of the requests around it, in order. The launch
inspector shows it under **Login, keyset and token requests**.

| `type` | `direction` | What is recorded |
| --- | --- | --- |
| `login-request` | `received` | `method`, `url` and the login `parameters` |
| `authentication-request` | `sent` | The platform's authentication `url` and the `parameters` sent to it |
| `keyset-download` | `sent` | The platform keyset `url`, `status` and `headers` |
| `token-request` | `sent` | `url`, `scope`, `clientId`, `audience`, `keyId`, `status`, `headers` and `grantedScope` |

Every entry has `at`. A failed request has `error`, and `body` when the platform
answered. A successful response body is never kept. LTI 1.1 and 2.0 launches have
no login, keyset or token steps, so they have no `trace`. Neither do launches saved
before this.

`GET /api/keyset-requests` lists the downloads of the harness keyset at
`/.well-known/jwks.json`: `url`, `status`, `headers` and `userAgent`. If the
platform refuses a token request, check that it asked for this keyset. A platform
may cache it, so no new request is not proof of a fault.

The trace never holds access tokens, client assertions, ID tokens, secrets or
cookie values, even with `REDACT_CREDENTIALS=false`. A `set-cookie` header is shown
as `[redacted]`, so you can see that a cookie was set. Run exports leave the trace
out.

The latest 50 token requests of a launch and 50 keyset downloads are kept. Values
from the browser are cut at 1000 characters and response text at 4000.

## Refused launches

A login or launch that the harness refuses is kept in
`GET /api/refused-launches` and in the **Refused launches** list in the
administration page. It is not in `/api/launches`.

| Field | Meaning |
| --- | --- |
| `stage` | `login` or `launch` |
| `status`, `reason` | The HTTP status and message the harness answered with |
| `version`, `messageType`, `launchPath` | When known |
| `platformId`, `consumerId`, `registrationId` | The registration, when it was found |
| `trace` | The requests up to the refusal |

A refused launch has a `launch-request` entry. It holds `state` and any platform
`error` for LTI 1.3, with the ID token's `alg` and `kid`. For LTI 1.1 and 2.0 it
holds the message type, version, resource link ID and OAuth fields without the
signature. Claims that were not accepted are not kept. The latest 100 are kept.
Anyone who can reach the harness can add entries, so old ones may be pushed out.

## Redacted responses

A platform error or debug page can repeat the request it received. Before the
harness shows or saves a response, it replaces the credentials it sent in that
request with `[redacted]`: the bearer token, OAuth signature, client assertion
and tool proxy secret. It also hides `Set-Cookie` values. The rest of the
response is unchanged.

Set `REDACT_CREDENTIALS=false` only when you must see exactly what the platform
sent back. Those values are then saved in the data volume and shown in the UI
and API. Use a throwaway site and delete the launches afterwards. Responses
already saved are not changed by this setting.

## Stored-URL migration regression

`scripts/upgrade-before.js` and `scripts/upgrade-after.js` run this check through
this API. See the [upgrade test guide](upgrade-test.md). They add no API routes.

To check another stored URL by hand, post an action against the **same launch ID**
after the upgrade, without a new launch. For line item actions, pass the saved URL
as `lineitemUrl`. Assert that `request.url` is the saved URL, that `success` is
true and that the Moodle gradebook has the new score. A redirect is a failure.

Passing the synthetic regression test alone is not evidence that a particular
Moodle migration preserves stored endpoints.

Anonymous launches (no `sub`, possibly empty roles) are accepted. Sending an AGS score requires a launching subject.

For `create-lineitem`, omitting `resourceLinkId` uses the received resource ID unchanged.
Pass a non-empty string to test an explicit association, or `null` to create a
standalone column. The chosen value is visible in the request transcript.

`ALLOW_NUMERIC_RESOURCE_LINK_ID=true` is an explicit runtime compatibility option:
strict mode otherwise rejects numeric LTI 1.3 resource IDs. Accepted compatibility
launches include `warnings`; tests should assert these as protocol deviations.


## AGS status, clearing and ordering tests

The score action supports `activityProgress` (`Initialized`, `Started`, `InProgress`,
`Submitted`, `Completed`) and `gradingProgress` (`FullyGraded`, `Pending`,
`PendingManual`, `Failed`, `NotReady`). Defaults remain Completed/FullyGraded.
`scoreMaximum` defaults to 100 and must be positive. Scores may exceed the maximum
(extra credit); Basic Outcomes retains its separate 0–100 input range.

`scoreGiven:null` or `scoreMode:"null"` sends JSON null.
`scoreMode:omit` sends no scoreGiven member. Both are deliberate clearing operations.
Omitting scoreGiven without an explicit mode remains an input error. A supplied
`timestamp` must be ISO 8601 with fractional seconds and a timezone; it is preserved
verbatim, including deliberately older timestamps. The tool never turns Pending
into FullyGraded or generates a fresh time over an explicit caller timestamp.

See [MDL-89973 reproduction and expected states](MDL-89973.md). Assert actual LMS
grade and completion as well as the HTTP/service transcript.
