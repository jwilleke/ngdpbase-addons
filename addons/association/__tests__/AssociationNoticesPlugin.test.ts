/**
 * [{AssociationNotices}] over the real NoticeManager and core's in-memory add-on database
 * (#64, slice 8 of ngdpbase#2391). The viewer is the plugin context's userContext, as core hands it.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ActorContext } from '@jwilleke/ngdpbase-types';
import { buildAddonHost, formatters, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import NoticeManager, { type NoticeDb } from '../managers/NoticeManager.js';
import { ASSOCIATION_LEDGER_TABLE, ASSOCIATION_MIGRATIONS } from '../managers/migrations.js';
import AssociationNoticesPlugin from '../plugins/AssociationNoticesPlugin.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const host = buildAddonHost('association', defaults);
const poster = { username: 'board.chair', roles: ['executive'], isAuthenticated: true } as unknown as ActorContext;
const resident = { username: 'pat', roles: ['occupant'], isAuthenticated: true } as unknown as ActorContext;
const visitor = { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false } as unknown as ActorContext;

type TestDb = NoticeDb & { close(): void };
const POSTER_ID = 'urn:uuid:7b1c0f0e-0000-4000-8000-00000000a001';

describe('[{AssociationNotices}]', () => {
  let db: TestDb;
  let manager: NoticeManager;
  let topics: string[];
  let bumped: string[];
  let today: string;

  beforeEach(() => {
    db = openAddonTestDatabase('association', { migrations: ASSOCIATION_MIGRATIONS as never, ledgerTable: ASSOCIATION_LEDGER_TABLE }, { slug: 'association', defaults }) as TestDb;
    topics = []; bumped = []; today = '2026-12-06';
    manager = new NoticeManager({
      db, host,
      decide: async (ctx, request) => ({ permit: (ctx as { username: string }).username === 'board.chair' && request.action === 'association-notice-post', applicable: true, reason: 'test' }) as never,
      recordAudit: async () => undefined,
      bump: async () => { bumped.push('NoticeManager'); },
      now: () => new Date(`${today}T15:00:00Z`)
    });
  });
  afterEach(() => { db.close(); });

  const answers = (over: Record<string, unknown> = {}) => ({ headline: 'Pool closes', text: 'The pool closes on Labor Day.', audience: 'Residents', showFrom: '2026-12-01', showUntil: '2026-12-20', ...over });
  const post = (id: string, over: Record<string, unknown> = {}) => manager.post(poster, { id, submittedBy: POSTER_ID, data: answers(over) });

  function render(viewer: ActorContext | undefined, params: Record<string, string> = { max: '3' }) {
    const context = {
      userContext: viewer, formatters, pageName: 'Home', linkGraph: {},
      dependsOn: (topic: string) => { topics.push(topic); },
      engine: {
        getManager: (name: string) => name === 'NoticeManager' ? manager
          : name === 'PolicyDecisionPoint' ? { permits: async (ctx: { username: string }, action: string) => ctx.username === 'board.chair' && action === 'association-notice-post' }
            : undefined
      }
    };
    return AssociationNoticesPlugin.execute(context as never, params);
  }

  test('is named AssociationNotices', () => {
    expect(AssociationNoticesPlugin.name).toBe('AssociationNotices');
  });

  test('a signed-out render has no notice text and no button', async () => {
    await post('n-1');
    for (const viewer of [visitor, undefined]) {
      const html = await render(viewer);
      expect(html).not.toContain('Pool closes');
      expect(html).not.toContain('Labor Day');
      expect(html).not.toMatch(/Post a notice/i);
    }
  });

  test('a signed-in non-poster sees the notices and no button', async () => {
    await post('n-1');
    const html = await render(resident);
    expect(html).toContain('Pool closes');
    expect(html).toContain('The pool closes on Labor Day.');
    expect(html).not.toMatch(/Post a notice/i);
  });

  test('a poster sees the notices and the button', async () => {
    await post('n-1');
    const html = await render(poster);
    expect(html).toContain('Pool closes');
    expect(html).toMatch(/Post a notice/i);
  });

  test('shows the posted date, ends with See all to the Board Notices page, and names no one', async () => {
    await post('n-1');
    const html = await render(resident);
    expect(html).toContain('2026-12-06');
    expect(html).toContain('href="/view/Board%20Notices"');
    expect(html.indexOf('See all')).toBeGreaterThan(html.indexOf('Pool closes'));
    expect(html).not.toContain('board.chair');
    expect(html).not.toContain(POSTER_ID);
  });

  test('a notice outside its dates is absent, on either side, and again after it expires', async () => {
    await post('before', { headline: 'Starts later', showFrom: '2026-12-10' });
    await post('after', { headline: 'Ended', showFrom: '2026-11-01', showUntil: '2026-12-05' });
    await post('now');
    const html = await render(resident);
    expect(html).not.toContain('Starts later');
    expect(html).not.toContain('Ended');
    expect(html).toContain('Pool closes');
    today = '2026-12-21';
    expect(await render(resident)).not.toContain('Pool closes');
  });

  test('posting makes a notice appear without a restart, and tells the page cache', async () => {
    expect(await render(resident)).not.toContain('Fresh news');
    await post('n-2', { headline: 'Fresh news' });
    expect(bumped).toEqual(['NoticeManager']);
    expect(await render(resident)).toContain('Fresh news');
  });

  test('a refused post does not tell the page cache', async () => {
    await manager.post(resident, { id: 'n-3', submittedBy: POSTER_ID, data: answers() });
    expect(bumped).toEqual([]);
  });

  test('declares its dependence on the notice store and the date', async () => {
    await render(resident);
    expect(topics).toContain('NoticeManager');
    expect(topics).toContain('Clock');
  });

  test('an owners-only notice never appears in this list', async () => {
    await post('o-1', { headline: 'Owners secret', audience: 'Owners only' });
    for (const viewer of [resident, poster, visitor]) expect(await render(viewer)).not.toContain('Owners secret');
  });

  test('shows at most max notices, newest first, and 3 when max is missing or not a number', async () => {
    for (const [i, day] of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].entries()) {
      today = day;
      await post(`m-${i}`, { headline: `Notice ${i}` });
    }
    const three = await render(resident, {});
    expect(three).not.toContain('Notice 0');
    expect(three.indexOf('Notice 3')).toBeLessThan(three.indexOf('Notice 2'));
    expect(three.indexOf('Notice 2')).toBeLessThan(three.indexOf('Notice 1'));
    expect(await render(resident, { max: 'lots' })).not.toContain('Notice 0');
    const one = await render(resident, { max: '1' });
    expect(one).toContain('Notice 3');
    expect(one).not.toContain('Notice 2');
    expect(await render(resident, { max: '50' })).toContain('Notice 0');
  });

  test('prints notice markup as text', async () => {
    await post('x-1', { headline: '<script>alert(1)</script>', text: '<img src=x onerror=alert(1)>' });
    const html = await render(resident);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  test('with no notice it says so, still ends with See all, and a poster still has the button', async () => {
    const html = await render(poster);
    expect(html).toMatch(/No notices/i);
    expect(html).toContain('See all');
    expect(html).toMatch(/Post a notice/i);
  });

  test('without the notice store it shows nothing', async () => {
    const html = await AssociationNoticesPlugin.execute({ userContext: resident, formatters, dependsOn: () => undefined, engine: { getManager: () => undefined } } as never, {});
    expect(html).toBe('');
  });
});
