import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FALLBACK_NODE_RANGE,
  isCompatibleNodeVersion,
  normalizeNodeRange,
  resolveNodeRequirement,
} from '../src/node-runtime.mjs'

test('normalizes valid semver ranges and rejects garbage', () => {
  assert.equal(normalizeNodeRange('^24.22.3 || >=26.13.1'), '^24.22.3 || >=26.13.1')
  assert.equal(normalizeNodeRange('  >=24.0.0  '), '>=24.0.0')
  assert.equal(normalizeNodeRange(''), null)
  assert.equal(normalizeNodeRange(null), null)
  assert.equal(normalizeNodeRange(42), null)
  assert.equal(normalizeNodeRange('not a range || rm -rf /'), null)
})

test('prefers the target range, then the installed range, then the fallback', () => {
  assert.equal(
    resolveNodeRequirement('^24.22.3 || >=26.13.1', '>=24.0.0'),
    '^24.22.3 || >=26.13.1',
  )
  assert.equal(resolveNodeRequirement('bad range', '>=24.0.0'), '>=24.0.0')
  assert.equal(resolveNodeRequirement(null, undefined), FALLBACK_NODE_RANGE)
})

test('checks Node versions against the explicit DSH requirement when given', () => {
  const range = '^24.22.3 || >=26.13.1'
  assert.equal(isCompatibleNodeVersion('v24.22.3', range), true)
  assert.equal(isCompatibleNodeVersion('v24.24.0', range), true)
  assert.equal(isCompatibleNodeVersion('v26.13.1', range), true)
  assert.equal(isCompatibleNodeVersion('v24.15.0', range), false)
  assert.equal(isCompatibleNodeVersion('v26.13.0', range), false)
  assert.equal(isCompatibleNodeVersion('not-a-version', range), false)
})

test('keeps the historical fallback range when no DSH metadata is available', () => {
  assert.equal(isCompatibleNodeVersion('v22.19.0'), true)
  assert.equal(isCompatibleNodeVersion('v24.15.0'), true)
  assert.equal(isCompatibleNodeVersion('v20.19.0'), false)
})
