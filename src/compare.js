// Compare two run exports. Exit code 0: equal, 1: differences, 2: bad input.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { compareRuns, formatDifference } from './runs.js';

const USAGE = 'Usage: node src/compare.js reference.json candidate.json [--map FROM=TO]... [--ignore REGEX]... [--strict-ids] [--no-default-ignores] [--json]';

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { map: { type: 'string', multiple: true }, ignore: { type: 'string', multiple: true }, 'strict-ids': { type: 'boolean' }, 'no-default-ignores': { type: 'boolean' }, json: { type: 'boolean' } },
  });
  if (positionals.length !== 2) throw new Error(USAGE);
  const [reference, candidate] = positionals.map(file => JSON.parse(readFileSync(file, 'utf8')));
  const result = compareRuns(reference, candidate, { map: values.map, ignore: values.ignore, strictIds: values['strict-ids'], defaultIgnores: !values['no-default-ignores'] });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const difference of result.differences) console.log(formatDifference(difference));
    console.log(`${result.equal ? 'Equal' : `${result.differences.length} difference(s)`}: ${result.scenarios.length} scenario(s), ${result.ignored} ignored`);
  }
  process.exitCode = result.equal ? 0 : 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
