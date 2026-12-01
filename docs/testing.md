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
on the first run; the registration is immutable and subsequent runs reuse it.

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

## LTI 2.0 tool proxy registration

`npm test` runs `test/lti2.test.js` against a fake Moodle (profile and tool proxy
services, with Moodle's exact-Accept and OAuth body-hash checks). For the real flow:
create a registration (`POST /api/lti2/registrations` with your Moodle origin), then in
Moodle open *Site administration > Plugins > Activity modules > External tool > Manage
external tool registrations*, configure a registration with the returned URL (select
the `basic-lti-launch-request` capability and the *Tool Proxy* service) and click the
tick. Expect Accepted for the default config. With `toolServices: ["tcp:NoSuchService"]`
a fixed Moodle returns 400 (Rejected); an unfixed one returns 500, shown in the
registration's `response.body`. The Moodle web server must forward the Authorization
header to PHP (see [Moodle setup](moodle.md#apache--php-fpm-authentication)). The tool
URL needs only to be reachable from the browser; Moodle never calls the harness here.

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
