import { test } from 'node:test';

import { check, scenarios } from '#@/test/conformance/cases.ts';
import { reference } from '#@/test/conformance/reference.ts';

test('the fixed control plans retain the v1 motion rulings', () => {
  check(scenarios, reference);
});
