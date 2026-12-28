<?php
// This file is part of Moodle - http://moodle.org/
//
// Moodle is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Moodle is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with Moodle.  If not, see <https://www.gnu.org/licenses/>.

/**
 * Create the LTI test data on a development site, before or after LTI moves to core_ltix.
 *
 * Safe to run again: everything is found by a fixed name and reused. Nothing is deleted
 * except temporary resource links that this script creates. See docs/moodle.md.
 *
 * @package    core_ltix
 * @copyright  2026 Matt Porritt <matt.porritt@moodle.com>
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

define('CLI_SCRIPT', true);
require($argv[1] ?? '/var/www/html/config.php');
require_once($CFG->libdir . '/testing/generator/lib.php');
require_once($CFG->libdir . '/filelib.php');
require_once($CFG->dirroot . '/mod/lti/lib.php');
require_once($CFG->dirroot . '/mod/lti/locallib.php');
\core\session\manager::set_user(get_admin());
// Moodle prints debugging notices. Collect them for stderr, so stdout holds only the JSON.
ob_start();

const HARNESS_TYPE_13 = 'Harness real Moodle 1.3';
const HARNESS_TYPE_11 = 'Harness real Moodle 1.1';
const HARNESS_TYPE_20 = 'Harness real Moodle 2.0';
const HARNESS_PLACEMENT = 'mod_lti:activityplacement';

/**
 * Call the core_ltix helper if the site has it, otherwise the mod_lti function it replaced.
 *
 * @param string $helper Method of \core_ltix\helper.
 * @param string $legacy The mod_lti function.
 * @param mixed ...$args Arguments for either.
 * @return mixed
 */
function harness_lti(string $helper, string $legacy, ...$args) {
    if (method_exists('\core_ltix\helper', $helper)) {
        return \core_ltix\helper::$helper(...$args);
    }
    return $legacy(...$args);
}

/**
 * The origin of a URL, as the harness lists trusted origins.
 *
 * @param string $url An absolute URL.
 * @return string
 */
function harness_origin(string $url): string {
    $parts = parse_url($url);
    if (empty($parts['scheme']) || empty($parts['host'])) {
        throw new RuntimeException('Not an absolute URL: ' . $url);
    }
    return $parts['scheme'] . '://' . $parts['host'] . (isset($parts['port']) ? ':' . $parts['port'] : '');
}

/**
 * Find the tool type with a fixed name, and refuse to reuse one that points somewhere else.
 *
 * @param string $name Tool name.
 * @param string $launchurl Expected tool URL.
 * @return stdClass|null
 */
function harness_find_type(string $name, string $launchurl): ?stdClass {
    global $DB;
    $types = $DB->get_records('lti_types', ['name' => $name], 'id');
    if (count($types) > 1) {
        throw new RuntimeException("More than one tool is named '$name'. Remove the extra ones first.");
    }
    $type = reset($types) ?: null;
    if ($type && $type->baseurl !== $launchurl) {
        throw new RuntimeException("Tool '$name' points at {$type->baseurl}, not $launchurl. " .
            'Set HARNESS_TOOL_URL to match it, or remove the tool.');
    }
    return $type;
}

/**
 * Create a configured site tool.
 *
 * @param string $name Tool name.
 * @param string $launchurl Tool URL.
 * @param array $config Tool form values.
 * @return stdClass
 */
function harness_add_type(string $name, string $launchurl, array $config): stdClass {
    global $DB;
    $config += [
        'lti_toolurl' => $launchurl,
        'lti_sendname' => 1,
        'lti_sendemailaddr' => 1,
        'lti_acceptgrades' => 1,
        'lti_launchcontainer' => 5,
        'lti_coursevisible' => 1,
        'lti_contentitem' => 1,
        'lti_toolurl_ContentItemSelectionRequest' => $launchurl,
    ];
    $id = harness_lti('add_type', 'lti_add_type',
        (object)['name' => $name, 'baseurl' => $launchurl, 'state' => 1], (object)$config);
    return $DB->get_record('lti_types', ['id' => $id], '*', MUST_EXIST);
}

/**
 * Call the harness management API.
 *
 * @param string $method GET or POST.
 * @param string $url Full URL.
 * @param string $token Harness token.
 * @param array|null $body JSON body for a POST.
 * @return array Decoded response.
 */
function harness_api(string $method, string $url, string $token, ?array $body = null): array {
    // This is the developer's own tool, so Moodle's outbound URL rules do not apply.
    $curl = new curl(['ignoresecurity' => true]);
    $curl->setHeader(['Authorization: Bearer ' . $token, 'Accept: application/json', 'Content-Type: application/json']);
    $options = ['CURLOPT_FOLLOWLOCATION' => 0, 'CURLOPT_TIMEOUT' => 30];
    $response = $method === 'GET' ? $curl->get($url, [], $options) : $curl->post($url, json_encode($body), $options);
    $status = (int)($curl->get_info()['http_code'] ?? 0);
    $data = json_decode((string)$response, true);
    if ($status < 200 || $status > 299 || !is_array($data)) {
        $detail = $curl->get_errno() ? $curl->error : (is_array($data) ? ($data['error'] ?? '') : '');
        throw new RuntimeException("Harness API $method $url failed with HTTP $status. $detail");
    }
    return $data;
}

/**
 * Create the LTI 2.0 tool by running a real tool proxy registration against the harness.
 *
 * @param string $launchurl Tool URL.
 * @param string $apiurl Harness URL as this container reaches it.
 * @param string $token Harness token.
 * @return array The tool type, or the reason there is none.
 */
function harness_lti2_tool(string $launchurl, string $apiurl, string $token): array {
    global $CFG, $DB;

    $proxies = $DB->get_records('lti_tool_proxies', ['name' => HARNESS_TYPE_20], 'id');
    if (count($proxies) > 1) {
        throw new RuntimeException("More than one tool proxy is named '" . HARNESS_TYPE_20 . "'.");
    }
    $proxy = reset($proxies) ?: null;
    // State 3 is "accepted".
    if ($proxy && (int)$proxy->state === 3) {
        $type = $DB->get_record('lti_types', ['toolproxyid' => $proxy->id]);
        if (!$type) {
            return ['status' => 'stale', 'reason' => 'The tool proxy was accepted but its tool is gone. Delete the registration in Moodle.'];
        }
        foreach (harness_api('GET', $apiurl . '/api/lti2/registrations', $token) as $registration) {
            if (($registration['status'] ?? '') === 'success' && ($registration['guid'] ?? '') === $proxy->guid) {
                return ['status' => 'reused', 'type' => harness_find_type(HARNESS_TYPE_20, $launchurl)];
            }
        }
        return ['status' => 'stale', 'reason' => 'This harness does not have the secret for the registered tool proxy ' .
            '(another harness or a reset data volume). Delete the registration in Moodle and run again.'];
    }

    $registration = harness_api('POST', $apiurl . '/api/lti2/registrations', $token, [
        'name' => HARNESS_TYPE_20,
        'origins' => [harness_origin($CFG->wwwroot)],
        'toolServices' => ['tcp:ToolProxy.collection', 'tcp:ToolProxySettings', 'tcp:ToolProxyBindingSettings', 'tcp:LtiLinkSettings'],
    ]);
    if (!$proxy) {
        $id = harness_lti('add_tool_proxy', 'lti_add_tool_proxy', (object)[
            'lti_registrationname' => HARNESS_TYPE_20,
            'lti_registrationurl' => $registration['registrationUrl'],
        ]);
        $proxy = $DB->get_record('lti_tool_proxies', ['id' => $id], '*', MUST_EXIST);
    }
    // What Moodle's Register button does: mark the proxy pending, then the browser posts this form to the tool.
    $proxy->regurl = $registration['registrationUrl'];
    $proxy->state = 2;
    $DB->update_record('lti_tool_proxies', $proxy);
    $params = harness_lti('build_registration_request', 'lti_build_registration_request', $proxy);

    $curl = new curl(['ignoresecurity' => true]);
    $curl->post($apiurl . parse_url($registration['registrationUrl'], PHP_URL_PATH), http_build_query($params, '', '&'),
        ['CURLOPT_FOLLOWLOCATION' => 0, 'CURLOPT_TIMEOUT' => 60]);
    $status = (int)($curl->get_info()['http_code'] ?? 0);
    $location = '';
    foreach ($curl->getResponse() as $header => $value) {
        if (strcasecmp($header, 'location') === 0) {
            $location = is_array($value) ? end($value) : $value;
        }
    }
    parse_str((string)parse_url(trim($location), PHP_URL_QUERY), $query);
    if (($query['status'] ?? '') !== 'success') {
        $message = str_replace([$proxy->secret, $token], '[redacted]', (string)($query['lti_errormsg'] ?? ''));
        return ['status' => 'failed', 'reason' => "Registration did not succeed (HTTP $status). $message " .
            "Harness registration {$registration['id']} has the details."];
    }

    $type = $DB->get_record('lti_types', ['toolproxyid' => $proxy->id], '*', MUST_EXIST);
    // Activate it, as an administrator does for a new tool.
    $type->state = 1;
    harness_lti('update_type', 'lti_update_type', $type, new stdClass());
    return ['status' => 'created', 'type' => $DB->get_record('lti_types', ['id' => $type->id], '*', MUST_EXIST)];
}

// What this site has. Detected from the code and database, never from the version number.
$dbman = $DB->get_manager();
$detected = [
    'coreLtix' => method_exists('\core_ltix\helper', 'add_type'),
    'servicePrefix' => core_component::get_plugin_list('ltixservice') ? 'ltixservice' : 'ltiservice',
    'resourceLinks' => $dbman->table_exists('lti_resource_link'),
    'placementTables' => $dbman->table_exists('lti_placement'),
    // The activity chooser reads placements once this method exists.
    'activitiesUsePlacements' => method_exists('\core_ltix\local\placement\placement_repository',
        'get_tools_with_enabled_placement'),
];
$prefix = $detected['servicePrefix'];

$password = getenv('HARNESS_FIXTURE_PASSWORD');
if (!$password) {
    throw new RuntimeException('Set HARNESS_FIXTURE_PASSWORD for the synthetic test accounts');
}
$secret = getenv('HARNESS_LEGACY_SECRET') ?: $password;

$toolurl = rtrim((string)getenv('HARNESS_TOOL_URL'), '/');
if (!$toolurl) {
    // A tool registered by hand or by dynamic registration tells us where the harness is.
    $existing = $DB->get_records('lti_types', ['name' => HARNESS_TYPE_13], 'id', 'baseurl', 0, 1);
    if (!$existing) {
        throw new RuntimeException('Set HARNESS_TOOL_URL to the public origin of the harness');
    }
    $toolurl = harness_origin(reset($existing)->baseurl);
}
$launchurl = $toolurl . '/lti/launch';

$generator = new testing_data_generator();

$courses = [];
foreach ([
    'first' => ['LTI-HARNESS-20261028', 'LTI harness integration test'],
    'second' => ['LTI-HARNESS-SECOND', 'LTI harness second course'],
] as $key => [$shortname, $fullname]) {
    $courses[$key] = $DB->get_record('course', ['shortname' => $shortname])
        ?: $generator->create_course(['shortname' => $shortname, 'fullname' => $fullname, 'numsections' => 1]);
}

$users = [];
foreach (['student' => 'Student', 'teacher' => 'Teacher', 'student2' => 'Student Two'] as $key => $lastname) {
    $username = 'harness_' . $key . '_20261028';
    $user = $DB->get_record('user', ['username' => $username]) ?: $generator->create_user([
        'username' => $username,
        'password' => $password,
        'firstname' => 'Harness',
        'lastname' => $lastname,
        'email' => $username . '@example.invalid',
    ]);
    foreach ($courses as $course) {
        $generator->enrol_user($user->id, $course->id, $key === 'teacher' ? 'editingteacher' : 'student');
    }
    $users[$key] = ['id' => (int)$user->id, 'username' => $username];
}
foreach ($courses as $course) {
    $generator->enrol_user(get_admin()->id, $course->id, 'editingteacher');
}

$types = [];
$types['modern'] = harness_find_type(HARNESS_TYPE_13, $launchurl) ?: harness_add_type(HARNESS_TYPE_13, $launchurl, [
    'lti_ltiversion' => '1.3.0',
    'lti_keytype' => 'JWK_KEYSET',
    'lti_publickeyset' => $toolurl . '/.well-known/jwks.json',
    'lti_initiatelogin' => $toolurl . '/lti/login',
    'lti_redirectionuris' => $launchurl,
    $prefix . '_gradesynchronization' => 2,
    $prefix . '_memberships' => 1,
    $prefix . '_toolsettings' => 1,
]);
$types['legacy'] = harness_find_type(HARNESS_TYPE_11, $launchurl) ?: harness_add_type(HARNESS_TYPE_11, $launchurl, [
    'lti_ltiversion' => 'LTI-1p0',
    'lti_resourcekey' => 'moodle-harness-legacy',
    'lti_password' => $secret,
    $prefix . '_memberships' => 1,
]);

$token = (string)getenv('HARNESS_TOKEN');
$apiurl = rtrim((string)getenv('HARNESS_API_URL') ?: $toolurl, '/');
$lti2 = $token ? harness_lti2_tool($launchurl, $apiurl, $token)
    : ['status' => 'skipped', 'reason' => 'Set HARNESS_TOKEN to register the LTI 2.0 tool.'];
if (isset($lti2['type'])) {
    $types['proxy'] = $lti2['type'];
}

// Where activities are chosen through placements, each tool needs the activity placement enabled.
if ($detected['activitiesUsePlacements']) {
    foreach ($types as $type) {
        $repository = '\core_ltix\local\placement\placement_repository';
        $placementid = $repository::get_placement_id($type->id, HARNESS_PLACEMENT, true);
        if (!$placementid) {
            throw new RuntimeException('The activity placement type is not registered on this site');
        }
        $repository::insert_or_update_placement_config((object)[
            'placementid' => $placementid,
            'name' => 'default_usage',
            'value' => 'enabled',
        ]);
    }
}

$manualurl = rtrim((string)getenv('HARNESS_MANUAL_URL'), '/');
if ($manualurl && harness_origin($manualurl) === harness_origin($toolurl)) {
    throw new RuntimeException('HARNESS_MANUAL_URL must be on another host or port than the tool, ' .
        'or Moodle assigns the preconfigured tool to the activity');
}

/**
 * Create an External tool activity, or reuse the one with the same name in the course.
 *
 * @param testing_data_generator $generator Data generator.
 * @param stdClass $course Course.
 * @param string $name Activity name.
 * @param array $settings Settings that differ from the defaults.
 * @return stdClass The lti record.
 */
function harness_activity(testing_data_generator $generator, stdClass $course, string $name, array $settings): stdClass {
    global $DB;
    $activity = $DB->get_record('lti', ['course' => $course->id, 'name' => $name]);
    if ($activity) {
        return $activity;
    }
    $created = $generator->create_module('lti', $settings + [
        'course' => $course->id,
        'name' => $name,
        // Empty credentials, so the tool's own are used.
        'resourcekey' => '',
        'password' => '',
        'launchcontainer' => 5,
        'grade' => 100,
        'instructorchoiceacceptgrades' => 1,
        'instructorchoiceallowroster' => 1,
        'instructorchoicesendname' => 1,
        'instructorchoicesendemailaddr' => 1,
    ]);
    return $DB->get_record('lti', ['id' => $created->id], '*', MUST_EXIST);
}

$wanted = [
    'modern' => ['first', 'Harness modern launch', 'modern'],
    'legacy' => ['first', 'Harness legacy launch', 'legacy'],
    'linkid' => ['first', 'Harness link id launch', 'modern'],
    'second' => ['second', 'Harness second course launch', 'modern'],
    'proxy' => ['first', 'Harness LTI 2.0 launch', 'proxy'],
];
if ($manualurl) {
    $wanted['manual'] = ['first', 'Harness manual launch', null];
}

$activities = [];
$skipped = [];
if (!$manualurl) {
    $skipped['manual'] = 'Set HARNESS_MANUAL_URL to a second harness on another host or port.';
}
foreach ($wanted as $key => [$coursekey, $name, $typekey]) {
    $course = $courses[$coursekey];
    if ($typekey !== null && !isset($types[$typekey])) {
        $skipped[$key] = $lti2['reason'] ?? 'No tool';
        continue;
    }
    if ($key === 'linkid' && $detected['resourceLinks']
            && !$DB->record_exists('lti', ['course' => $course->id, 'name' => $name])) {
        // Move the link ids ahead of the activity ids with temporary links, so this activity's two ids differ.
        $manager = '\core_ltix\local\placement\service\resource_link_manager';
        $target = (int)$DB->get_field_sql('SELECT MAX(id) FROM {lti}') + 10;
        for ($i = 0; $i < 10000; $i++) {
            $link = $manager::create_resource_link('core_ltix', 'harness_fixture', context_course::instance($course->id),
                (int)$types['modern']->id, 0, $launchurl, 'Temporary harness link');
            $linkid = (int)$link->get('id');
            $manager::delete_resource_link($link);
            if ($linkid >= $target) {
                break;
            }
        }
    }
    $settings = $typekey === null ? [
        'typeid' => 0,
        'toolurl' => $manualurl . '/lti/launch',
        'resourcekey' => 'moodle-harness-manual',
        'password' => $secret,
    ] : ['typeid' => $types[$typekey]->id, 'toolurl' => $types[$typekey]->baseurl];
    $activity = harness_activity($generator, $course, $name, $settings);
    $cm = get_coursemodule_from_instance('lti', $activity->id, $course->id, false, MUST_EXIST);
    $matched = harness_lti('get_instance_type', 'lti_get_instance_type', $activity);
    $linkrecord = $detected['resourceLinks'] ? $DB->get_field('lti_resource_link', 'id', [
        'component' => 'mod_lti', 'itemtype' => HARNESS_PLACEMENT, 'itemid' => $cm->id,
    ]) : false;
    $activities[$key] = [
        'id' => (int)$activity->id,
        'cmid' => (int)$cm->id,
        'courseid' => (int)$course->id,
        'url' => $CFG->wwwroot . '/mod/lti/view.php?id=' . $cm->id,
        // The LTI resource_link_id that Moodle sends.
        'resourceLinkId' => (string)$activity->id,
        // The core_ltix database link, where the site has them.
        'resourceLinkRecordId' => $linkrecord ? (int)$linkrecord : null,
        'toolTypeId' => $matched ? (int)$matched->id : null,
    ];
}
$link = $activities['linkid'];
if ($link['resourceLinkRecordId'] !== null && $link['resourceLinkRecordId'] === $link['id']) {
    throw new RuntimeException('The link id activity has equal ids. Delete it and run again.');
}

$urls = harness_lti('get_tool_type_urls', 'get_tool_type_urls', $types['modern']);
$typeconfig = harness_lti('get_type_config', 'lti_get_type_config', $types['modern']->id);
$toolorigin = harness_origin($CFG->wwwroot);
$consumers = [['name' => 'Moodle 1.1 harness', 'key' => 'moodle-harness-legacy', 'serviceOrigins' => [$toolorigin]]];
fwrite(STDERR, (string)ob_get_clean());
echo json_encode([
    'wwwroot' => $CFG->wwwroot,
    'moodleRelease' => $CFG->release,
    'detected' => $detected,
    'courseid' => (int)$courses['first']->id,
    'courses' => array_map(fn($course) => ['id' => (int)$course->id, 'shortname' => $course->shortname], $courses),
    'users' => $users,
    'activities' => $activities,
    'skipped' => (object)$skipped,
    'tools' => array_map(fn($type) => [
        'typeid' => (int)$type->id,
        'name' => $type->name,
        'ltiVersion' => $type->ltiversion,
        'toolUrl' => $type->baseurl,
    ], $types),
    'lti2Status' => $lti2['status'],
    'typeid' => (int)$types['modern']->id,
    'clientId' => $types['modern']->clientid,
    'deploymentIds' => [(string)$types['modern']->id],
    'authUrl' => $urls['authrequest'],
    'tokenUrl' => $urls['accesstoken'],
    'jwksUrl' => $urls['publickeyset'],
    // Bodies for POST /api/platforms and /api/consumers. Add the shared secret to each consumer yourself.
    'registration' => [
        'platform' => [
            'name' => 'Moodle 1.3 harness',
            'issuer' => $CFG->wwwroot,
            'clientId' => $types['modern']->clientid,
            'deploymentIds' => [(string)$types['modern']->id],
            'authUrl' => $urls['authrequest'],
            'tokenUrl' => $urls['accesstoken'],
            'jwksUrl' => $urls['publickeyset'],
        ],
        'consumers' => $consumers,
        'manualConsumer' => $manualurl ? ['name' => 'Moodle manual harness', 'key' => 'moodle-harness-manual',
            'serviceOrigins' => [$toolorigin], 'harness' => $manualurl] : null,
    ],
    'curlsecurityallowedport' => $CFG->curlsecurityallowedport ?? null,
    'config' => array_intersect_key($typeconfig, array_flip([
        $prefix . '_gradesynchronization', $prefix . '_memberships', $prefix . '_toolsettings', 'launchcontainer',
    ])),
], JSON_PRETTY_PRINT) . PHP_EOL;
