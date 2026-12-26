/**
 * The add-on's shipped access policies carry no `priority`: core ignores the key and warns on it
 * (ngdpbase#2419). Reads the raw config file, not core's merged config, which already strips it.
 */
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;

test('no shipped access policy has a priority', () => {
  const policies = defaults['ngdpbase.access.policies'] as Array<Record<string, unknown>>;
  expect(policies.length).toBeGreaterThan(0);
  const withPriority = policies.filter((p) => 'priority' in p).map((p) => p.id);
  expect(withPriority).toEqual([]);
});
