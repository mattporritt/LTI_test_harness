# Reproducible testing instructions

## Automated checks

1. Install Node.js 22+ and Docker. No npm install is necessary.
2. Run `npm run check` and `npm test`. Expect all protocol/HTTP integration tests to
   pass, including rejection paths and stored legacy URLs after process restart.
3. Run `docker build -t lti-test-harness:local .`.
4. Start with the README Compose instructions. `docker compose ps` should eventually
   report healthy. Open `/health`; expect `{"status":"ok","version":"0.1.0"}`.
5. Restart the service without removing its volume. Expect the same public JWKS,
   registrations, launch captures and saved line item IDs. Missing/short
   `HARNESS_TOKEN` must prevent startup. The image runs as the `node` user.

## Isolated manual/browser smoke (no LMS required)

The smoke fixture is intentionally under `/_smoke_test`. On Docker Desktop:

```sh
docker run -d --name lti-harness-validation \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8089:8080 \
  -e PUBLIC_URL=http://localhost:8089 \
  -e HARNESS_TOKEN=browser-validation-token \
  -v lti-harness-validation-data:/data lti-test-harness:local
node _smoke_test/platform.js
```

The fixture binds port 8092 and is a **synthetic platform**, not part of the tool
image. Linux Docker needs a host gateway mapping for `host.docker.internal`.
Keep it isolated to your local development machine. Use an empty dedicated volume
on the first run; subsequent runs reuse the registration.

1. Open `http://localhost:8092/`. It displays the exact platform registration values.
2. Open `http://localhost:8089/admin`, sign in as `admin` with
   `browser-validation-token`, enter those values and click **Register platform**.
   Expect the saved platform in Registrations. Submitting it twice should fail 409.
3. From the synthetic platform page choose **LtiResourceLinkRequest**, then the
   explicit **Return to platform** button. Expect the verified launch inspector.
4. Enter 4 and click **Check answer**; expect `correct:true, score:100`. Enter 3;
   expect a local incorrect result. No platform grade is sent by this action.
5. Send a score of 80; expect a scoped request to the exact `services.php/.../scores`
   path and `success:true`, HTTP 204. Try a negative score; expect a visible 400 error. Scores above the maximum are valid AGS extra credit.
6. Open the launch's original `/session/{id}` URL again. Read roster, line items and
   results; create a line item. Expect captures with methods, exact URLs and status.
7. Choose **LtiDeepLinkingRequest** on the platform page, complete the launch, select
   **One-question quiz**, edit the title and prepare the return. Click **Return to
   platform**. Expect **Deep Linking return verified**, preserved `browser-data`,
   title, `harness_content:quiz` and the correct deployment.
8. Choose **LtiSubmissionReviewRequest**. Expect synthetic-user's answer history,
   reviewer synthetic-teacher, and a read-only page without score/answer controls.
9. Choose **invalid-signature**. Complete the callback; expect a visible signature
   error and no recorded successful launch. Reposting a completed callback must fail.
10. Inspect keyboard focus on labels, content selector and buttons; labels must be
    announced and focus visible. Check the error and action-result announcements.
    Confirm controls fit a narrow viewport and details can be expanded by keyboard.

Stop the fixture with Ctrl-C. Remove only the named validation container with
`docker rm -f lti-harness-validation`. Remove its named volume separately only if
an intentional reset is wanted. Don't remove any shared Moodle resources.

## Real Moodle acceptance (separate integration run)

Follow [Moodle setup](moodle.md), then repeat launches as teacher and student, both
embedded and in a new window. Test Deep Linking, AGS/NRPS enabled/disabled, Basic
Outcomes, submission review, stored URLs after upgrade, backup/restore/course copy,
and the Moodle mobile app launch path. Confirm actual gradebook updates, not just
HTTP responses. Record the exact Moodle version and deployment configuration.
A fresh upstream-main browser pass is recorded in [current-main validation](moodle-main-validation.md), including Deep Linking and teacher submission review. The separate [development-baseline validation](moodle-validation.md) retains its branch-specific failures. MDL-89973 still reproduces on main; mobile remains unverified.

## Moodle test data

Run the [test data script](moodle.md#test-data-script) on each Moodle branch, then run
it again. The second run must print the same ids. Only `lti2Status` changes, from
`created` to `reused`. Then register the harness with the printed values, launch each
activity and check the grades in the Moodle user report.

## moodle-docker and provisional scores

Use the [optional service fragment](../integrations/moodle-docker/README.md) with the
normal wrapper and instance selection. The [MDL-89973 runner](MDL-89973.md) asserts
actual grades, completion, grade preservation, clearing and stale-update rejection.
It intentionally exits 1 against the unpatched branch; the harness unit suite must
still pass. Run only against dedicated synthetic test activities.

## Dynamic registration

Follow the [dynamic registration browser sequence](dynamic-registration.md#moodle-browser-setup),
including Pending → Activate and a learner launch/grade. `npm test` also exercises
an independent discovery/registration server followed by a signed LTI launch, plus
rejection, token handling, replay and pending-deployment cases.

## Editing and updating registrations

`npm test` covers these in `test/registration-update.test.js`. Against a real Moodle:

1. Register, launch as a student and send a grade.
2. Edit the platform in harness admin. On a site upgraded to the core_ltix endpoints,
   change `/mod/lti/` to `/ltix/` in the three platform URLs.
3. Send a grade from the old launch, then launch again. Check the gradebook.
4. In Moodle, use a new registration link and choose **Update** on the tool. Check
   that the harness shows one platform, updated.

## LTI 2.0 tool proxy registration

`npm test` runs `test/lti2.test.js` against a fake Moodle (profile and tool proxy
services, with Moodle's exact-Accept and OAuth body-hash checks). For the real flow,
the results recorded on Moodle main are in the
[validation record](lti2-registration-validation.md).

Browser steps (the registration URL is single use, so repeat step 1 for each attempt):

1. Create a registration for your Moodle origin:
   `POST /api/lti2/registrations` with `{"origins":["https://your-moodle"]}` (add
   `toolServices` to change what the tool proxy asks for). Copy the returned
   `registrationUrl`.
2. In Moodle as administrator open *Manage external tool registrations*
   (`/mod/lti/toolproxies.php`, or `/ltix/toolproxies.php` with LTI in core) and choose
   *Configure a new external tool registration*.
3. Enter a name and the `registrationUrl`. **Select at least one capability (for example
   `basic-lti-launch-request`) and at least one service (the *Tool Proxy* service);
   Moodle's form requires both.** Save.
4. In the Configured tab click the tick (Register) beside the new row. The harness runs
   the registration and Moodle shows the outcome.
5. Check the result in Moodle (Accepted, Pending or Rejected tab) and in the harness
   with `GET /api/lti2/registrations/{id}` (`status`, `response.status`, `response.body`).

| `toolServices` | Moodle with the MDL-90477 fix | Moodle without it |
| --- | --- | --- |
| default (`["tcp:ToolProxy.collection"]`) | 201, Accepted | 201, Accepted |
| an unknown service, e.g. `"tcp:NoSuchService"` | 400, Rejected | 500 `TypeError`, kept in `response.body`; stays Pending |
| a real service Moodle did not offer, e.g. `"tcp:Outcomes.LTI1"` with only *Tool Proxy* selected | 400, Rejected | 400, Rejected |

Requirements and gotchas:

- The registration URL must be reachable **from the browser** (the browser posts the
  form to it), and `PUBLIC_URL` should be that origin. Moodle never calls the harness
  in this flow, so a plain HTTP origin is fine. The harness itself must reach the Moodle
  profile and tool proxy URLs, and their origin must be listed in `origins`.
- The Moodle web server must forward the Authorization header to PHP (see
  [Moodle setup](moodle.md#apache--php-fpm-authentication)); without it the signed tool
  proxy request is rejected.
- Moodle refuses a second registration with the same registration URL while one is
  Pending or Accepted, so create a new harness registration for each attempt.
- A wrong `reg_password` (or a bad signature) makes Moodle answer 400 and leaves the
  registration Pending; the harness records `rejected` with Moodle's response.

### LTI 2.0 launches and Tool Settings

`npm test` covers these in `test/lti2-launch.test.js` (a fake Moodle verifies the proxy signature) and, for the
1.3 path, in `test/harness.test.js`. Against a real Moodle:

1. Register a proxy that asks for the settings services:
   `{"origins":["https://your-moodle"],"toolServices":["tcp:ToolProxy.collection","tcp:ToolProxySettings","tcp:ToolProxyBindingSettings","tcp:LtiLinkSettings"]}`,
   and select the matching services in Moodle's registration form (*Tool Settings* as well as *Tool Proxy*).
2. Accept the registration in Moodle, then add an *External tool* activity that uses the registered tool and open it.
   The browser must reach the harness (`PUBLIC_URL`). The launch inspector shows `Protocol 2.0`.
3. Use **Tool Settings** in the inspector to write and then read the system, context and link settings. The URLs
   come from the launch parameters Moodle sends (`system_setting_url`, `context_setting_url`, `link_setting_url`).
4. For a tool with no tool proxy (the MDL-90476 case), register the harness as an LTI 1.3 tool with the Tool
   Settings service enabled and custom parameters such as `system_setting_url=$ToolProxy.custom.url`, launch it, and use
   the same section: it requests a `toolsetting` bearer token and calls the `tool/{typeid}` settings URL. On Moodle
   without the MDL-90476 fix the write answers 500; with it the write succeeds. Moodle's token endpoint fetches the
   harness JWKS itself, so its HTTP security settings must allow that host and port.

The results recorded on Moodle main are in the [validation record](lti2-launch-settings-validation.md).

## Memberships

`npm test` covers these in `test/members.test.js`: context and link rosters, both
formats, role, page size, `rlid`, next pages, LTI 1.1 signatures and refusals.
Against a real Moodle:

1. Create an LTI 1.3 tool and an LTI 1.1 tool for the harness. Enable membership
   access on both and add the custom parameter
   `link_memberships_url=$LtiLink.memberships.url`.
2. Enrol a teacher and two students. Restrict one activity to a group that has
   only one of the students.
3. Launch as the teacher. In **Read roster**, read the context and link rosters.
   Compare the users with Moodle's participants list.
4. Try `role` `Instructor` and `Learner`, `limit` `1` and then the next page URL,
   and `rlid` with a valid id, `999999` and `abc`.

## LTI 1.1 content selection

`npm test` covers this in `test/content-item.test.js`: the signed response, `data`,
the browser form, bad signatures, replays and the other refusals. Moodle does not
send `data` or `accept_multiple=false`, so only these tests cover them.

Against a real Moodle, follow the
[README steps](../README.md#optional-lti-11-content-selection). Then save the
activity, launch it as a student, send an outcome grade and check the gradebook.

## Response shapes

`npm test` covers these in `test/deep-linking.test.js`, for LTI 1.3 and 1.1, by API
and by browser form. Against a real Moodle, open the activity settings, click
**Select content**, and for each try:

1. Return three items with different titles, custom parameters, icons and grade
   items, one with no grade item. Click **Save and return to course**. Check each
   activity and its grade item, then launch one as a student.
2. Return no items, then with `msg`, then with `errormsg`.
3. Return raw `content_items` such as `"broken"` and check the error Moodle shows.

Before MDL-91041, Moodle passes the returned items to `js_call_amd`. With developer
debugging shown on screen, several items are too large for it and the return page
shows that notice instead. Set `$CFG->debugdisplay = 0` to test several items there.

## Content types

`npm test` covers each type by API and form, refusals, the override, LTI 1.1 and a
round trip through platform mode.

Against a real Moodle, add an activity, click **Select content** and:

1. Check **Launch context** shows the course, and that there is no activity yet.
2. Return the quiz. Save, launch as a student, send a grade and check the gradebook.
3. Choose **Select content** again. The type list must offer only what Moodle accepts.
4. Call `deep-link` with another `type` and check that the harness refuses it.
5. Tick the override, return each other type and record what Moodle does with it.

For a platform that accepts every type, use platform mode: create a Deep Linking
launch with `"deepLinking":{"accept_types":["ltiResourceLink","link","html","image","file"],"accept_multiple":true}`
and read the items from `GET /api/platform/launches/{id}`.

## Platform mode

`npm test` includes `test/platform.test.js`, which runs the harness as a platform
against a small stand-in tool: the full OIDC sequence, claim content, single-use and
expiry handling, authentication request validation, claim overrides, invalid
signatures, GET and POST login initiation, and verified Deep Linking responses.

For a real tool, follow the [platform mode guide](platform-mode.md): register the two
sides, create a launch with `POST /api/platform/launches`, open its `launchUrl`, and
read the issued claims or Deep Linking result from `GET /api/platform/launches/{id}`.
The guide's [validation record](platform-mode.md#validation-record) lists what has been
exercised against Moodle.
