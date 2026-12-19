/**
 * SEC-01 redaction contract tests. All fixtures are synthetic; no real token
 * material may ever appear here.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ERROR_CODES, redactErrorText } from '../src/safe-text.js'

test('redacts Bearer credential values', () => {
  const { text } = redactErrorText(new Error('upstream rejected Bearer abc123DEFG.hijKLMN.opq request'))
  assert.match(text, /Bearer \*\*\*/)
  assert.doesNotMatch(text, /abc123DEFG/)
})

test('redacts sk-* API keys', () => {
  const { text } = redactErrorText(new Error('key sk-abcdefghijklmnopqrst refused'))
  assert.match(text, /sk-\*\*\*/)
  assert.doesNotMatch(text, /abcdefghijklmnopqrst/)
})

test('redacts long opaque runs but keeps short words', () => {
  const { text } = redactErrorText(new Error('failed for account alpha with Zz9Xk2Lm8Qw4Rs7Ty1Uv6Nb3'))
  assert.match(text, /account alpha/)
  assert.doesNotMatch(text, /Zz9Xk2Lm8Qw4Rs7Ty1Uv6Nb3/) // 24-char run → ***
  assert.match(text, /\*\*\*/)
})

test('redacts email-ish addresses', () => {
  const { text } = redactErrorText(new Error('operator jane.doe@example.com notified'))
  assert.match(text, /\[email\]/)
  assert.doesNotMatch(text, /jane\.doe@example\.com/)
  assert.match(text, /operator \[email\] notified/)
})

test('keeps stable machine codes, defaults otherwise', () => {
  assert.equal(redactErrorText(Object.assign(new Error('x'), { code: 'ROUTE_OCCUPIED' })).code, 'ROUTE_OCCUPIED')
  assert.equal(redactErrorText(new Error('x')).code, ERROR_CODES.OPERATION_FAILED)
  // A lowercase ad-hoc code is not part of the stable vocabulary.
  assert.equal(redactErrorText(Object.assign(new Error('x'), { code: 'lowercase_code' })).code, ERROR_CODES.OPERATION_FAILED)
})

test('caps text length and collapses whitespace to one line', () => {
  const capped = redactErrorText(new Error('word '.repeat(200)), { maxLen: 40 })
  assert.ok(capped.text.length <= 40)
  const multiline = redactErrorText(new Error('first\nsecond\tthird'))
  assert.equal(multiline.text, 'first second third')
})

test('non-string throwables and empty messages get a safe default', () => {
  assert.deepEqual(redactErrorText('boom'), { text: 'boom', code: ERROR_CODES.OPERATION_FAILED })
  const empty = redactErrorText(new Error(''))
  assert.equal(empty.text, ERROR_CODES.OPERATION_FAILED)
  assert.equal(empty.code, ERROR_CODES.OPERATION_FAILED)
})