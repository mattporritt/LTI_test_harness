# Stored-URL upgrade test

This test shows that service URLs saved before a Moodle upgrade still work after
it. One script saves the URLs. The other uses them again, without a new launch.

It checks four URLs:

- the activity's line item;
- a line item that the script creates;
- the LTI 1.1 Basic Outcomes service;
- the token URL of the LTI 1.3 registration.

## Before you start

You need:

- Node.js 22 or later on your computer.
- A development Moodle site on 5.3. Use synthetic users and grades only.
- A running harness that both Moodle and your browser can reach. Keep its data
  volume through the whole test.
- An LTI 1.3 tool registered in both systems, with grade services that allow line
  item management.
- An LTI 1.1 consumer registered in the harness, with the Moodle origin as a
  trusted outcome origin.
- One External tool activity for each tool, with a maximum grade and grade
  passback turned on.

As a student, launch the LTI 1.3 activity and then the LTI 1.1 activity.

On Moodle 5.3.2, dynamic registration of a new tool can fail with HTTP 500 when
developer debugging is shown on screen. MDL-90863 covers this. Turn off
**Display debug messages**, or register the tool by hand.

## Before the upgrade

```sh
export HARNESS_URL=https://lti-harness.example.test
export HARNESS_TOKEN=your-harness-token
node scripts/upgrade-before.js
```

Set `NODE_EXTRA_CA_CERTS` if the harness uses a private certificate authority.

The script picks the newest suitable launch of each version. Use `--launch13 <id>`
and `--launch11 <id>` to choose others. It creates a line item called **Upgrade
test column**, sends a score to each target and reads it back. It saves the launch
ids and URLs to `upgrade-state.json`, or the file given with `--state`. The file
holds no tokens or secrets. Nothing is saved if a check fails.

Expected grades for the student are 41 for the activity, 42 for the new column and
43 for the LTI 1.1 activity, each out of 100.

## Upgrade Moodle

Upgrade the code and the database only. Do not reinstall the site. Do not edit the
tool in Moodle, the registration in the harness or the harness data.

## After the upgrade

```sh
node scripts/upgrade-after.js
```

Do not launch again first. The script sends new scores to the saved URLs and reads
them back. It gets new tokens from the saved token URL. It exits with a non-zero
code if any URL fails.

A URL fails when:

- it answers with a redirect or 404, or refuses the request;
- the score is accepted but the new value cannot be read back;
- the harness no longer holds the saved URL.

The result lists each URL with `WORKS` or `FAILS`.

### Moved line items

A line item can report a new `id` while the saved URL still works. The result then
says **Moved** and shows the new `id`. This does not fail the test. It happens when
Moodle moves its endpoints from `/mod/lti/` to `/ltix/`. A tool that matches line
items by `id` would see a different value, so check that this is expected.

[AGS 2.0](https://www.imsglobal.org/spec/lti-ags/v2p0) section 3.2.3 says the id
may occasionally change, but that a platform should aim at keeping it stable.

## Check the gradebook

The scripts read results through the service. Also check what Moodle shows:

1. Log in to Moodle as a teacher or administrator.
2. Open the course, then **Grades**, then **Grader report**.
3. Find the student who launched.
4. Compare the three columns with the scores in the script output.

After the "after" script the expected grades are 71, 72 and 73 out of 100. A
second run of either script adds one to a score that would not change.

## Later launches

The new column belongs to the same activity. Moodle then has two line items for
it, so later LTI 1.3 launches send the `lineitems` URL but no `lineitem` URL. The
saved launch is not affected. To start again, use a new activity.
