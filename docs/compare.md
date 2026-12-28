# Comparing runs

Use this to check that a Moodle branch behaves like `main`. You run the same steps
on both sites, export each run and compare the two files.

The comparison covers what the tool receives: launch claims and the responses to
service calls. It also compares the requests the harness sent, including the URLs
Moodle gave it.

## Set up

1. Use one Moodle site per branch, each with its own database and data directory.
2. Use a separate harness data volume for each site.
3. Set up both sites the same way, in the same order: users, course, tools and
   activities. Use synthetic users only.
4. To name a scenario in Moodle, add this to the activity's **Custom parameters**:

```text
harness_scenario=student-resource
```

You can also name a launch in the harness, under **Run and scenario** on the launch
page. Use this for Deep Linking and submission review launches, or when two users
open the same activity. A name set in the harness wins over the custom parameter.

## Run the steps on main

1. In `/admin`, under **Runs**, enter a run name such as `main` and click
   **Set active run**.
2. Do the Moodle and harness steps. For example: launch as a student, send a score,
   read results, line items and the roster.
3. Clear the run name and click **Set active run** again.
4. Click **Export main** to download the run, or use the API:

```sh
curl --fail-with-body "$TOOL_URL/api/runs/main" \
  -H "Authorization: Bearer $HARNESS_TOKEN" -o main.json
```

## Run the same steps on the branch

Do the same on the branch site and its harness, with a run name such as `branch`.
Do the steps in the same order. Export it as `branch.json`.

## Compare

```sh
node src/compare.js main.json branch.json
```

Exit code 0 means equal, 1 means there are differences and 2 means the input or an
option is wrong. `--json` prints the result as JSON.

A branch that moves LTI to core changes `/mod/lti/` URLs to `/ltix/`. Without a
map, each of those URLs is reported. To see only the other differences:

```sh
node src/compare.js main.json branch.json --map /ltix/=/mod/lti/
```

The map changes the candidate (second) file only. Repeat `--map` for more moves.
The harness never assumes either path. You can also compare in `/admin` under
**Compare two runs**, by pasting the other site's export.

Example output:

```text
ONLY IN CANDIDATE student-resource[0].claims.custom.colour "blue"
CHANGED student-resource[0].claims.resource_link.title: reference "Quiz" candidate "Quiz 2"
```

`student-resource[0]` is the first launch of that scenario. `claims.context.title`
is a claim. `actions.score[0]` is the first score call of the launch.

## What is matched and ignored

| Value | Treatment |
| --- | --- |
| Nonces, times, state, OAuth signatures, `sesskey`, sourcedid hash and launch id, POX message ids | Not compared. They must still be present on both sides |
| `Date`, `ETag`, `Content-Length`, cookie and connection headers | The same |
| Platform and harness origins | Replaced by `{platform}` and `{tool}` |
| User, context, resource link, deployment, client and line item ids | May differ between runs, but one id must stand for one id everywhere. `--strict-ids` compares them exactly |
| `tool_platform.version`, `tool_consumer_info_version` | Ignored, and counted. `--no-default-ignores` reports them |
| Everything else | Compared exactly, including the type: `"2"` differs from `2` |

`--ignore REGEX` leaves out paths you expect to differ, for example
`--ignore 'claims\.resource_link\.title$'`.

## Keep two runs comparable

- Scenarios are matched by name. Repeated launches of one scenario are matched in
  the order they happened. A launch without a scenario is reported as a difference.
- Calls in one launch are matched by action name and order.
- Lists, such as roster members, are compared by position. One extra user can
  show as several differences.
- To repeat a run on the same site, remove what the last run added, such as a Deep
  Linking activity or a new line item. Otherwise the next line item list is longer.
- A launch that the harness refuses is not recorded. It shows as missing from that
  run.
- Exports hold the names and email addresses that the platform sent. Use synthetic
  users.

These rules follow the launch parity tools on the `lti-analysis/launch-parity-tools`
branch of the Moodle fork, which compare launch data built in PHP.
