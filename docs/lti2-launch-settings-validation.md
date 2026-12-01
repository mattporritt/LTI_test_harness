# LTI 2.0 launches and Tool Settings: validation against Moodle main

1 December 2026. Real browser-driven and API-driven checks against `https://webserver2` on upstream
Moodle `main`, commit `7e0fe783245` (6.0dev, Build 20261124). The harness ran as a container
(`lti-test-harness:local`) on the Moodle Docker network, published at `http://localhost:8081`.
This is the evidence for [issue #3](https://github.com/mattporritt/LTI_test_harness/issues/3). It builds on
[LTI 2.0 registration validation](lti2-registration-validation.md).

## Answer to the issue's open question

MDL-90476 (tool settings cannot be saved for a tool with no tool proxy) **does not need the LTI 2.0 flow**.
Moodle's `systemsettings.php` serves `config_type=tool` with a numeric tool type id to LTI 1.3 tools that
present a bearer token with the `toolsetting` scope; no tool proxy exists on that path. The harness's
Tool Settings client therefore works for both LTI 2.0 proxies (OAuth signed with the proxy shared secret)
and LTI 1.3 tools (bearer token), and the MDL-90476 check below uses an LTI 1.3 tool.

## Results

| # | Scenario | Result |
| --- | --- | --- |
| A1 | Register a proxy asking for the Tool Proxy and settings services (`tcp:ToolProxy.collection`, `tcp:ToolProxySettings`, `tcp:ToolProxyBindingSettings`, `tcp:LtiLinkSettings`); Moodle form with *Tool Proxy* and *Tool Settings* selected | 201, harness `success`, Moodle state **Accepted** |
| A2 | Launch an External tool activity using the registered tool | Harness verifies the launch signed with the proxy shared secret; recorded as version `2.0`, consumer key = tool proxy guid |
| A3 | Same launch, proxy **without** message parameters | Moodle sends no settings URLs (see "Findings") |
| A4 | Tool Settings at system, context and link level, simple and full format, signed with the proxy secret | All `PUT` 200 and `GET` 200 returning what was written; rows visible in `lti_tool_settings` with the right proxy, course and module |
| B1 | LTI 1.3 tool, Tool Settings service enabled, launch verified | Moodle sends `system_setting_url`, `context_setting_url` and `link_setting_url` in the custom claim when the tool's custom parameters ask for `$ToolProxy.custom.url` and the like |
| B2 | 1.3 settings write on Moodle main with its schema (`lti_tool_settings.toolproxyid` NOT NULL) | **500** `dml_write_exception: null value in column "toolproxyid"` for system, context and link: **MDL-90476 reproduced** |
| B3 | Same writes with the MDL-90476 fix applied (temporary patch, see below) | **200** for system, context and link; reads return the written values |

## Findings that changed the harness

- **A3 / proxy parameters.** In LTI 2.0 the tool asks for settings URLs through `parameter` entries on its
  resource handler message (`{name, variable}`, for example `ToolProxy.custom.url`). Without them Moodle
  sends nothing. The harness now adds `system_setting_url`, `context_setting_url` and `link_setting_url`
  for whichever settings services the registration requests. Moodle sends them as `custom_<name>`.
- **B1 / `{link_id}`.** For 1.3 Moodle leaves a literal `{link_id}` in `link_setting_url`. The harness
  fills it with the launch's resource link id.
- Moodle's token endpoint fetches the tool's JWKS itself. On the shared dev site its HTTP security
  settings block the Docker network (`172.16.0.0/12`) and port 8080, which surfaced as a Moodle 400
  (`Undefined array key "http_code"`) on the token request. See "Environment notes".

## Steps

2.0: see [testing](testing.md#lti-20-launches-and-tool-settings). For 1.3 (the MDL-90476 path):

1. Add the harness platform (`POST /api/platforms`) with Moodle's issuer, `auth.php`, `token.php`, `certs.php`,
   the client id and the deployment id (the tool type id).
2. In Moodle create an LTI 1.3 tool with *Tool Settings* enabled, the harness login and launch URLs, the harness
   JWKS URL, and custom parameters `system_setting_url=$ToolProxy.custom.url`,
   `context_setting_url=$ToolProxyBinding.custom.url`, `link_setting_url=$LtiLink.custom.url`. Add an activity.
3. Launch it, then use `settings-put` and `settings-get` (inspector or `POST /api/launches/{id}/actions`).

## Temporary changes (all reverted)

- **MDL-90476 fix (B3).** The fix branch (`main_MDL-90476`) is based on an older weekly release, so only its
  non-test files (`install.xml`, `upgrade.php`, `locallib.php`, `version.php`) were applied to the checked-out
  `main` as an uncommitted patch, the CLI upgrade was run (`--allow-unstable`), and the patch was then reverted
  with `git checkout`. `git status` on the Moodle tree shows no tracked changes; nothing was committed.
- **Schema.** The shared dev DB had a nullable `toolproxyid` left by an earlier branch upgrade. For B2 it was
  set back to NOT NULL (main's schema) after deleting two leftover NULL rows; after B3 it was set back again
  and the `mod_lti` version row returned to the checked-out code's value.
- **HTTP security.** `curlsecurityblockedhosts` had `172.16.0.0/12` removed and `curlsecurityallowedport`
  gained `8080` so that Moodle could fetch the harness JWKS inside the Docker network; both were restored.
- **Activities.** Activities for the registered tools were created with Moodle's `add_moduleinfo()` from a
  CLI script, and the new tool types set to *Configured* (the UI's Activate). The launches themselves were
  made through Moodle's own `launch.php` in the browser.

## Environment notes

- The same unrelated dev-site issues as in the registration record apply (HTTPS 500 after saving the
  registration form from a stale HTMLPurifier schema; the `triggerExternalRegistrationComplete` console error).
- The `lti2-dev` container and its data volume, the Moodle tool types 17 to 22 and the registrations 1 to 13
  remain in the dev database.

## Not covered

- Moodle versions other than this `main` commit; platforms other than Moodle.
- The bubble parameter (`?bubble=distinct|all`), settings `DELETE`/merge semantics and re-registration.
- A bad proxy signature against the real settings service (covered by `npm test` against a fake Moodle).
