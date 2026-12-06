/**
 * NoticeManager over core's in-memory add-on database, opened under this add-on's own
 * declaration (#62, slice 6 of ngdpbase#2391). Nothing is written to disk.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ActorContext } from '@jwilleke/ngdpbase-types';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import NoticeManager, { type NoticeAuditRecord, type NoticeDb } from '../managers/NoticeManager.js';
import { ASSOCIATION_LEDGER_TABLE, ASSOCIATION_MIGRATIONS } from '../managers/migrations.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const host = buildAddonHost('association', defaults);
const executive = { username: 'board.chair', roles: ['executive'], isAuthenticated: true, ipAddress: '192.0.2.7' } as unknown as ActorContext;
const occupant = { username: 'pat', roles: ['occupant'], isAuthenticated: true, ipAddress: '192.0.2.8' } as unknown as ActorContext;
const visitor = { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false, ipAddress: '192.0.2.9' } as unknown as ActorContext;

type TestDb = NoticeDb & { close(): void; prepare(sql: string): { all(...p: unknown[]): unknown[]; run(...p: unknown[]): unknown; get(...p: unknown[]): unknown } };
const openDb = (): TestDb => openAddonTestDatabase('association', { migrations: ASSOCIATION_MIGRATIONS as never, ledgerTable: ASSOCIATION_LEDGER_TABLE }, { slug: 'association', defaults }) as TestDb;

const ANSWERS = { headline: 'Pool closes', text: 'The pool closes on Labor Day.', audience: 'Residents', showFrom: '2026-12-06', showUntil: '2026-12-20' };
const POSTER = 'urn:uuid:7b1c0f0e-0000-4000-8000-00000000a001';

describe('NoticeManager', () => {
  let db: TestDb;
  let audits: NoticeAuditRecord[];
  let order: string[];
  let auditFails: boolean;
  let asked: Array<{ who: string; action: string }>;

  beforeEach(() => {
    db = openDb();
    audits = []; order = []; auditFails = false; asked = [];
  });
  afterEach(() => { db.close(); });

  function open(today = '2026-12-06'): NoticeManager {
    return new NoticeManager({
      db, host,
      decide: async (ctx, request) => {
        asked.push({ who: (ctx as { username: string }).username, action: request.action });
        const permit = (ctx as { username: string }).username === 'board.chair' && request.action === 'association-notice-post';
        return { permit, applicable: true, reason: 'test' } as never;
      },
      recordAudit: async (record) => {
        if (auditFails) throw new Error('audit sink down');
        order.push('audit');
        audits.push(record);
      },
      now: () => new Date(`${today}T15:00:00Z`)
    });
  }

  const rows = () => db.prepare('SELECT * FROM association_notices').all() as Array<Record<string, string>>;
  const post = (m: NoticeManager, ctx: ActorContext, data: Record<string, unknown> = ANSWERS, id = 'n-1') =>
    m.post(ctx, { id, submittedBy: POSTER, data });

  test('keeps a notice from a holder, with the poster, recorded first', async () => {
    const m = open();
    expect(await post(m, executive)).toEqual({ ok: true });
    expect(asked).toEqual([{ who: 'board.chair', action: 'association-notice-post' }]);
    expect(order).toEqual(['audit']);
    expect(rows()).toEqual([expect.objectContaining({
      id: 'n-1', headline: 'Pool closes', body: 'The pool closes on Labor Day.', audience: 'residents',
      show_from: '2026-12-06', show_until: '2026-12-20', posted_on: '2026-12-06', posted_by: POSTER
    })]);
    expect(audits[0]).toMatchObject({ action: 'notice-post', result: 'success', resource: 'n-1', ipAddress: '192.0.2.7', metadata: { noticeId: 'n-1', audience: 'residents' } });
    expect(String(audits[0]?.eventType)).toContain('notice-post');
  });

  test('the audit record names the notice and who it is for, never its headline or text', async () => {
    await post(open(), executive);
    expect(JSON.stringify(audits)).not.toContain('Pool closes');
    expect(JSON.stringify(audits)).not.toContain('Labor Day');
  });

  test.each([['an occupant without the permission', occupant], ['a signed-out visitor', visitor]])('refuses %s, asking the permission again, and stores nothing', async (_who, ctx) => {
    const m = open();
    const result = await post(m, ctx);
    expect(result).toMatchObject({ ok: false });
    expect(asked.map(a => a.action)).toEqual(['association-notice-post']);
    expect(rows()).toEqual([]);
    expect(audits).toEqual([]);
  });

  test('with no decision point behind it the answer is no', async () => {
    const m = new NoticeManager({ db, host, decide: async () => ({ permit: false, applicable: false, reason: 'no_decision_point' }) as never, recordAudit: async () => undefined });
    expect(await post(m, executive)).toMatchObject({ ok: false });
    expect(rows()).toEqual([]);
  });

  test('a record that cannot be written refuses the notice: nothing is stored', async () => {
    auditFails = true;
    await expect(post(open(), executive)).rejects.toThrow('audit sink down');
    expect(rows()).toEqual([]);
  });

  test('show-until before show-from is refused, and nothing is stored or recorded', async () => {
    const result = await post(open(), executive, { ...ANSWERS, showFrom: '2026-12-20', showUntil: '2026-12-06' });
    expect(result).toMatchObject({ ok: false, fields: { showUntil: expect.any(String) } });
    expect(rows()).toEqual([]);
    expect(audits).toEqual([]);
  });

  test('the same day for both is one day, and is accepted', async () => {
    expect(await post(open(), executive, { ...ANSWERS, showFrom: '2026-12-06', showUntil: '2026-12-06' })).toEqual({ ok: true });
  });

  test.each([
    ['no headline', { headline: ' ' }, 'headline'],
    ['no text', { text: '' }, 'text'],
    ['an audience that is not one of the two', { audience: 'Everyone' }, 'audience'],
    ['a show-from that is not a date', { showFrom: 'soon' }, 'showFrom'],
    ['a show-until that is not a real date', { showUntil: '2026-02-30' }, 'showUntil'],
    ['a headline over 200 characters', { headline: 'x'.repeat(201) }, 'headline'],
    ['text over 5000 characters', { text: 'x'.repeat(5001) }, 'text']
  ])('refuses %s', async (_what, change, field) => {
    const result = await post(open(), executive, { ...ANSWERS, ...change });
    expect(result).toMatchObject({ ok: false, fields: { [field]: expect.any(String) } });
    expect(rows()).toEqual([]);
  });

  test('headline and text are kept as plain text and escaped when read', async () => {
    const m = open();
    await post(m, executive, { ...ANSWERS, headline: '<script>alert(1)</script> & "co"', text: '<img src=x onerror=alert(1)>\nSecond line' });
    expect(rows()[0]).toMatchObject({ headline: '<script>alert(1)</script> & "co"', body: '<img src=x onerror=alert(1)>\nSecond line' });
    const [notice] = await m.current('residents');
    expect(notice?.headline).toBe('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;co&quot;');
    expect(notice?.text).toBe('&lt;img src=x onerror=alert(1)&gt;\nSecond line');
    expect(JSON.stringify(notice)).not.toMatch(/<(script|img)/);
  });

  describe('current', () => {
    const put = async (m: NoticeManager, id: string, change: Record<string, unknown>) => {
      expect(await post(m, executive, { ...ANSWERS, ...change }, id)).toEqual({ ok: true });
    };

    test('returns only the notices current today, both ends included', async () => {
      const m = open('2026-12-10');
      await put(m, 'before', { showFrom: '2026-12-11', showUntil: '2026-12-20' });
      await put(m, 'first', { showFrom: '2026-12-10', showUntil: '2026-12-20' });
      await put(m, 'last', { showFrom: '2026-12-01', showUntil: '2026-12-10' });
      await put(m, 'after', { showFrom: '2026-12-01', showUntil: '2026-12-09' });
      expect((await m.current('residents')).map(n => n.id).sort()).toEqual(['first', 'last']);
    });

    test('a day can be asked for, and is read as given', async () => {
      const m = open('2026-12-10');
      await put(m, 'later', { showFrom: '2026-12-15', showUntil: '2026-12-20' });
      expect(await m.current('residents')).toEqual([]);
      expect((await m.current('residents', '2026-12-16')).map(n => n.id)).toEqual(['later']);
    });

    test('a notice for owners is never returned to a reader asking for residents, and the other way round', async () => {
      const m = open();
      await put(m, 'for-owners', { audience: 'Owners only' });
      await put(m, 'for-residents', { audience: 'Residents' });
      expect((await m.current('residents')).map(n => n.id)).toEqual(['for-residents']);
      expect((await m.current('owners')).map(n => n.id)).toEqual(['for-owners']);
    });

    test('an audience that is not one of the two returns nothing', async () => {
      const m = open();
      await put(m, 'a', {});
      expect(await m.current('everyone' as never)).toEqual([]);
      expect(await m.current(undefined as never)).toEqual([]);
    });

    test('has no poster field, and names only what a page shows', async () => {
      const m = open();
      await put(m, 'a', {});
      const [notice] = await m.current('residents');
      expect(Object.keys(notice ?? {}).sort()).toEqual(['headline', 'id', 'postedOn', 'showFrom', 'showUntil', 'text']);
      expect(JSON.stringify(notice)).not.toContain(POSTER);
    });

    test('lists the newest first', async () => {
      const m = open();
      await put(m, 'old', { headline: 'Old', showFrom: '2026-12-01' });
      db.prepare(`UPDATE association_notices SET posted_on = '2026-12-01' WHERE id = 'old'`).run();
      await put(m, 'new', { headline: 'New' });
      expect((await m.current('residents')).map(n => n.id)).toEqual(['new', 'old']);
    });
  });
});
