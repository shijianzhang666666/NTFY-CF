import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validTopic, parsePriority, parseDurationMs, parseDelay, delayTooLong,
  parseActions, parseTags, filterSince, matchesFilters, upstreamTopicHash,
} from '../src/index.js';

test('topic validation', () => {
  assert.equal(validTopic('my-topic_123XYZ'), true);
  assert.equal(validTopic('has space'), false);
  assert.equal(validTopic('a/b'), false);
  assert.equal(validTopic('v1'), false);
  assert.equal(validTopic(''), false);
  assert.equal(validTopic('x'.repeat(65)), false);
});

test('priority parsing', () => {
  assert.equal(parsePriority('5'), 5);
  assert.equal(parsePriority('urgent'), 5);
  assert.equal(parsePriority('low'), 2);
  assert.equal(parsePriority('9'), undefined);
  assert.equal(parsePriority(''), undefined);
});

test('duration and delay parsing', () => {
  assert.equal(parseDurationMs('30m'), 1800000);
  assert.equal(parseDurationMs('2h'), 7200000);
  const now = 1_700_000_000_000;
  assert.equal(parseDelay('30m', now), now + 1800000);
  assert.equal(parseDelay(String(now / 1000 + 600), now), now + 600000);
  assert.equal(parseDelay('1s', now), null);
  assert.equal(delayTooLong('4d', now), true);
  assert.equal(delayTooLong('2d', now), false);
});

test('actions and tags parsing', () => {
  const a = parseActions(
    'view, Open mail, https://example.com; ' +
    'http, Mark read, https://example.com/read, method=POST, clear=true');
  assert.equal(a.length, 2);
  assert.equal(a[0].action, 'view');
  assert.equal(a[1].method, 'POST');
  assert.equal(a[1].clear, true);
  assert.deepEqual(parseTags('warning, skull'), ['warning', 'skull']);
  assert.equal(parseTags(''), undefined);
});

test('since filtering', () => {
  const now = 1_700_000_000_000;
  const msgs = [1, 2, 3].map((i) => ({
    id: `id${i}`, time: now / 1000 - (4 - i) * 60,
  }));
  assert.equal(filterSince(msgs, 'all', now).length, 3);
  assert.equal(filterSince(msgs, 'none', now).length, 0);
  assert.equal(filterSince(msgs, 'latest', now)[0].id, 'id3');
  assert.equal(filterSince(msgs, 'id1', now).length, 2);
  assert.equal(filterSince(msgs, '90s', now).length, 1);
  assert.equal(filterSince(msgs, 'unknown-id', now).length, 3);
});

test('message filters', () => {
  const msg = { id: 'a', message: 'hi', title: 'T', priority: 4,
    tags: ['warning'] };
  assert.equal(matchesFilters(msg, null), true);
  assert.equal(matchesFilters(msg, { priority: [4, 5] }), true);
  assert.equal(matchesFilters(msg, { priority: [1] }), false);
  assert.equal(matchesFilters(msg, { tags: ['warning'] }), true);
  assert.equal(matchesFilters(msg, { tags: ['skull'] }), false);
});

test('upstream topic hash is sha256 of topic URL', async () => {
  const hash = await upstreamTopicHash('https://ntfy.example.com/mytopic');
  assert.match(hash, /^[0-9a-f]{64}$/);
  const again = await upstreamTopicHash('https://ntfy.example.com/mytopic');
  assert.equal(hash, again);
});

import { decodeEncodedWords } from '../src/index.js';
test('decodeEncodedWords decodes RFC2047 B and Q titles', () => {
  const b64 = Buffer.from('[Mail] 验证码与安全: 测试', 'utf8')
    .toString('base64');
  assert.equal(decodeEncodedWords(`=?UTF-8?B?${b64}?=`),
    '[Mail] 验证码与安全: 测试');
  assert.equal(decodeEncodedWords('=?UTF-8?Q?=E9=AA=8C=E8=AF=81=E7=A0=81?='),
    '验证码');
  assert.equal(decodeEncodedWords('plain title'), 'plain title');
  assert.equal(decodeEncodedWords(undefined), undefined);
});

import { sanitizeParams, DEFAULT_PARAMS } from '../src/index.js';
test('sanitizeParams clamps and keeps defaults', () => {
  const p = sanitizeParams({ minTopicLength: 999, ttlHours: 0,
    publishPaused: true, bogus: 1 });
  assert.equal(p.minTopicLength, 64);
  assert.equal(p.ttlHours, 1);
  assert.equal(p.publishPaused, true);
  assert.equal(p.topicPerMin, DEFAULT_PARAMS.topicPerMin);
  assert.equal(sanitizeParams(null).maxBodyBytes, 4096);
});
