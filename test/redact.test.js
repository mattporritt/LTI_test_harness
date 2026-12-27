import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactor } from '../src/redact.js';

test('redacts bearer tokens and OAuth signatures, encoded or not', () => {
  assert.equal(redactor({ headers: { Authorization: 'Bearer abcdef123456' } })('got Bearer abcdef123456.'), 'got Bearer [redacted].');
  const clean = redactor({ headers: { Authorization: 'OAuth oauth_consumer_key="key", oauth_signature="ab%2Fcd%2Befgh%3D"' } });
  assert.equal(clean('ab%2Fcd%2Befgh%3D ab/cd+efgh= ab\\/cd+efgh= key'), '[redacted] [redacted] [redacted] key');
});

test('redacts client assertions and tool proxy secrets sent in the body', () => {
  assert.equal(redactor({ body: 'grant_type=client_credentials&client_assertion=aaaa.bbbb.cccc' })('echo aaaa.bbbb.cccc'), 'echo [redacted]');
  const body = JSON.stringify({ security_contract: { shared_secret: 'proxy-shared-secret' }, other: 'visible-value' });
  assert.equal(redactor({ body })('proxy-shared-secret visible-value'), '[redacted] visible-value');
});

test('leaves a response alone when nothing secret was sent', () => {
  for (const init of [undefined, {}, { body: '<xml/>' }, { body: '{broken' }]) assert.equal(redactor(init)('unchanged text'), 'unchanged text');
});
