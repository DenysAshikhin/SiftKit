import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SUMMARY_PROVIDER,
  SummaryProviderIdSchema,
  resolveSummaryProvider,
} from '../src/summary/types.ts';
import { isOversizedMockInput } from '../src/summary/request-runner.ts';
import { REMOVED_BACKEND_PROVIDER_ID } from './helpers/legacy-backend-fixtures.ts';

test('the default summary provider is the real provider', () => {
  assert.equal(DEFAULT_SUMMARY_PROVIDER, 'real');
  assert.equal(resolveSummaryProvider(undefined), 'real');
});

test('the provider domain is exactly real and mock', () => {
  assert.deepEqual(SummaryProviderIdSchema.options, ['real', 'mock']);
});

test('the provider domain never reuses an engine name', () => {
  assert.equal(SummaryProviderIdSchema.safeParse(REMOVED_BACKEND_PROVIDER_ID).success, false);
  assert.equal(SummaryProviderIdSchema.safeParse('exl3').success, false);
});

test('only the mock provider rejects oversized input', () => {
  assert.equal(isOversizedMockInput('mock', 100, 50), true);
  assert.equal(isOversizedMockInput('mock', 50, 50), false);
  assert.equal(isOversizedMockInput('mock', 10, 50), false);
  assert.equal(isOversizedMockInput('real', 100, 50), false);
});
