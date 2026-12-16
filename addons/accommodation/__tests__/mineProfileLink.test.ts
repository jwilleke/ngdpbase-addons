/**
 * ngdpbase-addons#87: My accommodation pointed every resident at /profile for "bills, payments and
 * balance", but the accounting card there is left off until a bill is issued, starts closed, and is
 * only for owners. The sentence is for a current owner, says the card comes with the first bill, and
 * links to the card so it opens (profile cards start closed, ngdpbase#2248).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const view = readFileSync(new URL('../views/accommodation-mine.ejs', import.meta.url), 'utf8');
const line = view.split('\n').find(l => l.includes('bills, payments and balance')) ?? '';

describe('My accommodation points an owner at the accounting card on their profile (#87)', () => {
  test('the sentence is shown only to a current owner, and says the card comes with the first bill', () => {
    expect(line).toContain("u.as.indexOf('owner') !== -1");
    expect(line).toContain('Once a bill has been issued');
  });

  test('the link opens the accounting card, which starts closed', () => {
    expect(line).toContain('href="/profile#profile-addon-accounting-receivables"');
    expect(view).not.toContain('balance are on <a href="/profile">');
  });
});
