# LTI 2.0 tool proxy registration: validation against Moodle main

1 December 2026. Real browser-driven registrations against `https://webserver2` on
upstream Moodle `main`, commit `7e0fe783245` (6.0dev, Build 20261124). The harness was a
container (`lti-test-harness:local`) on the Moodle Docker network, published at
`http://localhost:8081`. Scenarios 2 to 4 ran on the image built before the
`lti_version` change (revision `eda4220`); scenario 1 was re-run on the final image
(revision `368b283`, with `lti_version=LTI-2p0` appended to the profile URL). Moodle
never calls the harness in this flow, so plain HTTP is enough; only the browser needs
to reach the registration URL.

This is the evidence for [issue #2](https://github.com/mattporritt/LTI_test_harness/issues/2).
The feature is described in the [API reference](api.md#lti-20-tool-proxy-registration);
the browser steps are in [testing](testing.md#lti-20-tool-proxy-registration).

## Results

| # | Scenario | Harness config | Moodle before MDL-90477 fix | Moodle after MDL-90477 fix |
| --- | --- | --- | --- | --- |
| 1 | Happy path | defaults (`toolServices: ["tcp:ToolProxy.collection"]`) | 201, harness `success`, Moodle state **Accepted** | same (re-run with the fix applied) |
| 2 | Unknown service | `["tcp:ToolProxy.collection","tcp:NoSuchService"]` | **500**, `TypeError: get_class(): Argument #1 ($object) must be of type object, false given` at `toolproxy.php:141`; harness `rejected`, body captured; Moodle state stays **Pending** | **400**, harness `rejected`; Moodle state **Rejected** |
| 3 | Known service not offered | `["tcp:ToolProxy.collection","tcp:Outcomes.LTI1"]`, Moodle form has only *Tool Proxy* selected | **400**, harness `rejected`; Moodle state **Rejected** | not run: the code path is unchanged by the fix |
| 4a | Bad signature (platform side) | `reg_password` replaced with a wrong value | **400**, harness `rejected`; Moodle state stays **Pending** | not run: unaffected by the fix |
| 4b | Bad signature (harness side) | a request carrying an invalid `oauth_signature` | harness answers **401** and the registration stays `ready` (not consumed) | n/a: no Moodle involvement |

"Before" is unmodified `main`; it does not contain a fix for MDL-90477. "After" is the
same checkout with a temporary two-line reordering in
`public/mod/lti/service/toolproxy/classes/local/resources/toolproxy.php` (test for an
empty service before calling `get_class()`, so an unknown service id is added to the
error list). That edit was reverted afterwards; `git status` on the Moodle tree shows no
tracked changes and nothing was committed.

Notes on the results:

- **Scenario 3** exercises Moodle's real "services requested were offered" check. The
  service id `Outcomes.LTI1` exists (Basic Outcomes) but the registration offered only
  Tool Proxy, so Moodle rejects it. The harness records the 400 body and redirects the
  browser with `status=failure`.
- **Scenario 4a** works because Moodle verifies the OAuth 1.0 signature of the tool proxy
  `POST` with the registration's secret. The identical flow with the correct
  `reg_password` ends Accepted (scenario 1), so the 400 is attributable to the signature.
  Moodle returns 400 here, not 401.
- **Scenario 4b** is harness behaviour: Moodle itself posts the registration form
  unsigned (the harness accepts that unless `requireSignature` is on), but if a request
  carries `oauth_signature` it must verify, otherwise the harness answers 401 without
  fetching anything. This is also covered by `npm test`.

## Steps

Prepare once:

1. Moodle main running with the HTTP security settings allowing the harness's profile
   and tool proxy calls, and Apache forwarding the `Authorization` header to PHP
   (see [Moodle setup](moodle.md#apache--php-fpm-authentication)).
2. Start the harness (`PUBLIC_URL` must be an origin the browser can open) and note its
   admin token.

For each scenario:

1. Create a registration (one per attempt, the URL is single use):

   ```sh
   curl -s "$HARNESS_URL/api/lti2/registrations" \
     -H "Authorization: Bearer $HARNESS_TOKEN" -H 'Content-Type: application/json' \
     -d '{"name":"S2 unknown service","origins":["https://webserver2"],
          "toolServices":["tcp:ToolProxy.collection","tcp:NoSuchService"]}'
   ```

2. In Moodle as administrator: *Site administration > Plugins > Activity modules >
   External tool > Manage external tool registrations > Configure a new external tool
   registration*. Enter a name and the returned `registrationUrl`, select the
   `basic-lti-launch-request` capability and the *Tool Proxy* service, then save. Moodle's
   form requires at least one capability and one service.
3. Click the tick (Register) beside the new row in the Configured tab.
4. Read the outcome in Moodle (tab Accepted, Pending or Rejected) and in the harness
   (`GET /api/lti2/registrations/{id}`: `status`, `response.status`, `response.body`).

Scenario specifics:

- **2 and the "after" run**: apply the temporary Moodle edit described above, then repeat.
- **3**: `toolServices` as in the table; leave only *Tool Proxy* selected in Moodle.
- **4a**: instead of clicking Register, open the page Moodle shows in the frame
  (`/mod/lti/registration.php?id=<id>&sesskey=...`) and read the form's hidden fields
  (`reg_key`, `reg_password`, `tc_profile_url`, `launch_presentation_return_url`). `POST` them to the registration
  URL with `reg_password` changed. The harness then signs the tool proxy with the wrong secret.
- **4b**: `POST` the form to a fresh registration URL with `oauth_consumer_key` equal to
  `reg_key`, `oauth_signature_method=HMAC-SHA1`, a nonce, the current timestamp and a
  junk `oauth_signature`.

## Environment notes

- The shared Moodle database was one version ahead of this checkout (`mod_lti` and
  `ltiservice_gradebookservices` rows from a different branch), which put the admin
  tree into "downgrade" state and removed the registration admin page. I set the two
  `config_plugins` version rows to the checked-out code's versions and ran the CLI
  upgrade; there were no upgrade steps to apply. This is a local development database
  adjustment, not a harness or Moodle product change.
- On this checkout *Save changes* on the registration form answered HTTP 500 after the
  row was created, from `redirect()` (`Cannot retrieve value of undefined directive
  URI.AllowedSymbols`, a stale `HTMLPurifier/ConfigSchema/schema.ser` in developer
  debug mode). The registration is saved; I carried on by opening the manage page and
  the Register link directly. It is unrelated to LTI 2.0.
- On the Register page the browser console showed `window.parent.triggerExternalRegistrationComplete
  is not a function` after the harness redirect. It does not change the outcome (the
  states above come from Moodle's database and the harness record) and is a Moodle-side
  observation, not investigated further.
- Moodle refuses a second registration whose registration URL equals one that is
  Pending or Accepted ("duplicate registration URL"), so every attempt needs a new
  harness registration.
- Four older registrations from earlier development remain in this dev database.

## Not covered

- moodle-docker automated runs: the [integration fragment](../integrations/moodle-docker/README.md#lti-20-registration)
  documents how to point a registration at it, but the scenarios above were not run
  through that fragment.
- Moodle versions other than this `main` commit, and platforms other than Moodle.
- Launching or using a registered tool proxy (registration only is in scope).
