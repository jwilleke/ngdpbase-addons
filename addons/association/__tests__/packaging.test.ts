import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;

describe('association packaging', () => {
  test('package.json files ships the compiled plugins', () => {
    expect(read('package.json').files).toContain('plugins/*.js');
  });

  test('tsconfig include compiles the plugins', () => {
    expect(read('tsconfig.json').include).toContain('plugins/**/*.ts');
  });
});
