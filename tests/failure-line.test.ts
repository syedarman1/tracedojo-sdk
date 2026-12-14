// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import test from 'node:test';
import { failureLine } from '../packages/sdk/src/failure-line.js';

const existing = { id: 'order_existing', customerId: 'customer_8', totalCents: 900 };
const order = { id: 'order_1', customerId: 'customer_7', totalCents: 500 };

test('failure line: short values print in full', () => {
  assert.equal(
    failureLine({ label: 'Refunds', detail: 'x', expected: 1, actual: 2 }),
    'Refunds: expected 1, observed 2.',
  );
});

test('failure line: long lists name the extra item instead of cutting both off', () => {
  assert.equal(
    failureLine({
      label: 'Existing order kept, one new order added',
      detail: 'x',
      expected: [existing, order],
      actual: [existing, order, order],
    }),
    'Existing order kept, one new order added: expected 2 items, observed 3. Extra: {"id":"order_1","customerId":"customer_7","totalCents":500}.',
  );
});

test('failure line: long lists name missing items too', () => {
  assert.equal(
    failureLine({ label: 'Rows', detail: 'x', expected: [existing, order], actual: [existing] }),
    'Rows: expected 2 items, observed 1. Missing: {"id":"order_1","customerId":"customer_7","totalCents":500}.',
  );
});

test('failure line: without expected and actual, the detail is shown', () => {
  assert.equal(failureLine({ label: 'Done', detail: 'Never reported.' }), 'Done: Never reported.');
});

test('failure line: preferDetail prints the check sentence instead of cut-off JSON', () => {
  assert.equal(
    failureLine(
      { label: 'Matches control', detail: 'The final state differs: /notes has 2 items, the control had 1.', expected: { notes: [order] }, actual: { notes: [order, order] } },
      { preferDetail: true },
    ),
    'Matches control: The final state differs: /notes has 2 items, the control had 1.',
  );
});
