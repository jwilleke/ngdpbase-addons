/**
 * ResidencyManager.changeLink: the admin page's changes to the dated entries (#28),
 * against stand-in UserManager, decision point, audit sink and roles job. No files are written.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test } from 'vitest';
import type { ActorContext } from '@jwilleke/ngdpbase-types';
import { buildAddonHost } from '@jwilleke/ngdpbase-types/testing';
import ResidencyManager, { LinkChangeRefusedError, type UserRecord } from '../managers/ResidencyManager.js';
import { AccommodationRefusedError, type AccommodationAuditRecord } from '../managers/AccommodationManager.js';
import { SAMPLE_ACCOMMODATIONS, SAMPLE_USERS, TEST_TODAY } from './fixtures.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const host = buildAddonHost('accommodation', defaults);
const GRANTS: Record<string, string[]> = { treasurer: ['accommodation-read', 'accommodation-manage'], board: ['accommodation-read'] };

function contextFor(username: string): ActorContext {
  return { username, roles: [], isAuthenticated: true, ipAddress: '192.0.2.1' } as unknown as ActorContext;
}
const treasurer = contextFor('treasurer');

describe('ResidencyManager.changeLink (#28)', () => {
  let users: UserRecord[];
  let audits: AccommodationAuditRecord[];
  let order: string[];
  let auditFails: boolean;
  let writeFails: boolean;
  let followed: unknown[];
  let idOf: (c: unknown, username: string) => Promise<string | null>;

  beforeEach(() => {
    users = structuredClone(SAMPLE_USERS);
    audits = []; order = []; auditFails = false; writeFails = false; followed = [];
    idOf = async (_c, username) => (username === 'admin' ? 'urn:uuid:admin' : null);
  });

  function open(): ResidencyManager {
    const byId = new Map(SAMPLE_ACCOMMODATIONS.map(u => [u.id, u]));
    return new ResidencyManager({
      users: async () => structuredClone(users),
      accommodation: (id) => byId.get(id),
      today: () => TEST_TODAY,
      systemContext: (reason) => ({ username: 'system', roles: [], isAuthenticated: true, reason }) as unknown as ActorContext,
      identities: { find: async () => null, update: async () => undefined, idOf: (c, username) => idOf(c, username) },
      changes: {
        host,
        decide: async (c, { action }) => ({ permit: (GRANTS[(c as { username?: string }).username ?? ''] ?? []).includes(action), applicable: true, reason: 'test' }),
        recordAudit: async (record) => {
          if (auditFails) throw new Error('audit sink down');
          order.push(`audit:${record.result ?? 'success'}`);
          audits.push(record);
        },
        // UserManager.updateUser's function form: the update gets the account as stored now.
        updateUser: async (username, update, ctx) => {
          expect(ctx).toBe(treasurer); // written as the caller
          const fields = await update(structuredClone(users.find(u => u.username === username)!) as Record<string, unknown>);
          if (!fields) return;
          if (writeFails) throw new Error('disk full');
          order.push('write');
          users = users.map(u => (u.username === username ? { ...u, ...fields } : u));
        },
        followRoles: async (c) => { order.push('roles-job'); followed.push(c); }
      }
    });
  }

  const ownershipOf = (username: string) => users.find(u => u.username === username)?.ownership;
  const occupiesOf = (username: string) => users.find(u => u.username === username)?.occupies;
  const at = (username: string, type: 'owner' | 'occupant', index: number) => {
    const list = (type === 'owner' ? ownershipOf(username) : occupiesOf(username)) as unknown[];
    return { type, index, expected: JSON.stringify(list[index]) };
  };

  test('audit owner is the identity @id with the username beside it; no account or an unanswered lookup leaves the name (#2042)', async () => {
    const m = open();
    await m.changeLink(treasurer, 'admin', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'current', share: 100 } });
    expect(audits[0].metadata).toMatchObject({ owner: 'urn:uuid:admin', ownerUser: 'admin' });
    expect(audits[0].metadata).not.toHaveProperty('username');
    audits.length = 0;
    await m.changeLink(treasurer, 'pat.example', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'current', share: 10 } });
    expect(audits[0].metadata).toMatchObject({ owner: 'pat.example', ownerUser: 'pat.example' });
    audits.length = 0;
    idOf = async () => { throw new Error('identity store down'); };
    await m.changeLink(treasurer, 'admin', { op: 'add', link: { parcel: '66-00002.000', type: 'owner', from: '2026-10-01', to: 'current', share: 10 } });
    expect(audits[0].metadata).toMatchObject({ owner: 'admin', ownerUser: 'admin' });
  });

  test('adds an owner entry, recorded first, then starts the roles job as the caller', async () => {
    const m = open();
    const result = await m.changeLink(treasurer, 'admin', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'current', share: 100 } });
    // a unit with no owners: the first one starts a new ownership period (#43)
    expect(ownershipOf('admin')).toEqual([{ typeOfGood: '66-00003.000', ownedFrom: '2026-10-01', ownedThrough: 'current', share: 100, period: expect.any(String) }]);
    expect(order).toEqual(['audit:success', 'write', 'roles-job']);
    expect(audits[0]).toMatchObject({
      user: 'treasurer', action: 'owner-add', resource: '66-00003.000', resourceType: 'accommodation',
      metadata: { owner: 'urn:uuid:admin', ownerUser: 'admin', field: 'ownership', fields: ['ownedFrom', 'ownedThrough', 'period', 'share', 'typeOfGood'] }
    });
    expect(JSON.stringify(audits[0])).not.toContain('2026-10-01'); // names, never values
    expect(result).toEqual({ changed: true, at: { type: 'owner', index: 0, expected: JSON.stringify((ownershipOf('admin') as unknown[])[0]) } });
    expect(followed).toEqual([treasurer]);
    // where it landed is enough to remove it again
    await open().changeLink(treasurer, 'admin', { op: 'remove', at: result.at! });
    expect(ownershipOf('admin')).toEqual([]);
  });

  test('ends a current occupancy on a date', async () => {
    const m = open();
    await m.changeLink(treasurer, 'lee.renter', { op: 'end', at: at('lee.renter', 'occupant', 0), on: '2026-09-30' });
    expect(occupiesOf('lee.renter')).toEqual([{ roleName: 'occupant', accommodation: '66-00001.000', startDate: '2023-02-01', endDate: '2026-09-30' }]);
    expect(audits[0]).toMatchObject({ action: 'occupant-end', metadata: { fields: ['endDate'] } });
  });

  test('corrects an entry, keeping fields the page does not show, and fixes a malformed one', async () => {
    users = users.map(u => (u.username === 'pat.example'
      ? { ...u, ownership: [{ typeOfGood: '66-00001.000', ownedFrom: '2015-06-01', ownedThrough: 'current', share: 50, acquiredFrom: 'old.owner' }] } : u));
    const m = open();
    await m.changeLink(treasurer, 'pat.example', { op: 'correct', at: at('pat.example', 'owner', 0), link: { parcel: '66-00001.000', type: 'owner', from: '2015-06-15', to: 'current', share: 50 } });
    expect(ownershipOf('pat.example')).toEqual([{ typeOfGood: '66-00001.000', ownedFrom: '2015-06-15', ownedThrough: 'current', share: 50, acquiredFrom: 'old.owner' }]);
    expect(audits[0]).toMatchObject({ action: 'owner-correct', metadata: { fields: ['ownedFrom'] } });

    await m.changeLink(treasurer, 'broken.links', { op: 'correct', at: at('broken.links', 'owner', 0), link: { parcel: '66-00001.000', type: 'owner', from: '2020-01-01', to: '2021-12-31', share: 100 } });
    expect(ownershipOf('broken.links')).toEqual([{ typeOfGood: '66-00001.000', ownedFrom: '2020-01-01', ownedThrough: '2021-12-31', share: 100 }]);
  });

  test('a correction with a new type moves the entry to the other list, in one write', async () => {
    const m = open();
    await m.changeLink(treasurer, 'lee.renter', { op: 'correct', at: at('lee.renter', 'occupant', 0), link: { parcel: '66-00001.000', type: 'owner', from: '2023-02-01', to: 'current', share: 50 } });
    expect(occupiesOf('lee.renter')).toEqual([]);
    // an occupant made an owner joins the unit's ownership period (#43)
    expect(ownershipOf('lee.renter')).toEqual([{ typeOfGood: '66-00001.000', ownedFrom: '2023-02-01', ownedThrough: 'current', share: 50, period: 'p1-now' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'owner-correct', metadata: { field: 'ownership', movedFrom: 'occupies' } });

    await expect(m.changeLink(treasurer, 'pat.example', { op: 'correct', at: at('pat.example', 'owner', 0), link: { parcel: '66-00001.000', type: 'occupant', from: '2015-06-01', to: 'current' } }))
      .resolves.toEqual({ changed: true });
    expect(ownershipOf('pat.example')).toEqual([]);
  });

  test('a correction that changes nothing writes and records nothing', async () => {
    const m = open();
    const link = { parcel: '66-00001.000', type: 'owner' as const, from: '2015-06-01', to: 'current', share: 50 };
    expect(await m.changeLink(treasurer, 'pat.example', { op: 'correct', at: at('pat.example', 'owner', 0), link })).toEqual({ changed: false });
    expect(order).toEqual([]);
  });

  test('removes an entry entered by mistake', async () => {
    const m = open();
    await m.changeLink(treasurer, 'sam.example', { op: 'remove', at: at('sam.example', 'owner', 1) });
    expect(ownershipOf('sam.example')).toEqual([{ typeOfGood: '66-00001.000', ownedFrom: '2015-06-01', ownedThrough: 'current', share: 50, period: 'p1-now' }]);
    expect(audits[0]).toMatchObject({ action: 'owner-remove', resource: '66-00002.000', metadata: { fields: [] } });
  });

  test('refused by policy: nothing recorded, nothing written', async () => {
    const m = open();
    const change = { op: 'add' as const, link: { parcel: '66-00003.000', type: 'owner' as const, from: '2026-10-01', to: 'current', share: 100 } };
    await expect(m.changeLink(contextFor('board'), 'admin', change)).rejects.toBeInstanceOf(AccommodationRefusedError);
    // sabotage check: a role named "admin" in the subject does not stand in for the permission
    await expect(m.changeLink({ username: 'board', roles: ['admin'], isAuthenticated: true } as unknown as ActorContext, 'admin', change)).rejects.toBeInstanceOf(AccommodationRefusedError);
    expect(order).toEqual([]);
  });

  test('an audit record that cannot be written refuses the change', async () => {
    const m = open();
    auditFails = true;
    await expect(m.changeLink(treasurer, 'admin', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'current', share: 100 } })).rejects.toThrow('audit sink down');
    expect(ownershipOf('admin')).toBeUndefined();
  });

  test('a write that fails is recorded as a failure and thrown; the roles job is not started', async () => {
    const m = open();
    writeFails = true;
    await expect(m.changeLink(treasurer, 'admin', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'current', share: 100 } })).rejects.toThrow('disk full');
    expect(order).toEqual(['audit:success', 'audit:failure']);
    expect(audits[1].metadata).toMatchObject({ reason: 'disk full' });
    expect(followed).toEqual([]);
  });

  test.each([
    ['nobody', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'current', share: 100 } }, 'no account named nobody'],
    ['admin', { op: 'add', link: { parcel: '99-99999.000', type: 'owner', from: '2026-10-01', to: 'current', share: 100 } }, 'no accommodation 99-99999.000'],
    ['admin', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-13-01', to: 'current', share: 100 } }, 'must be a date YYYY-MM-DD'],
    ['admin', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'soon', share: 100 } }, 'or "current"'],
    ['admin', { op: 'add', link: { parcel: '66-00003.000', type: 'owner', from: '2026-10-01', to: 'current', share: Number.NaN } }, 'share must be a percent'],
    ['admin', { op: 'add', link: { parcel: '66-00003.000', type: 'occupant', from: '2026-10-01', to: '2026-09-01' } }, 'before it starts']
  ] as const)('refuses, with the reason, writing nothing: %s %o', async (username, change, message) => {
    const m = open();
    await expect(m.changeLink(treasurer, username, change as never)).rejects.toThrow(message);
    await expect(m.changeLink(treasurer, username, change as never)).rejects.toBeInstanceOf(LinkChangeRefusedError);
    expect(order).toEqual([]);
  });

  test('refuses an entry that changed since the page showed it', async () => {
    const m = open();
    const stale = at('pat.example', 'owner', 0);
    users = users.map(u => (u.username === 'pat.example' ? { ...u, ownership: [{ typeOfGood: '66-00001.000', ownedFrom: '2015-06-01', ownedThrough: 'current', share: 40 }] } : u));
    await expect(m.changeLink(treasurer, 'pat.example', { op: 'remove', at: stale })).rejects.toThrow('has changed since the page was shown');
    await expect(m.changeLink(treasurer, 'pat.example', { op: 'remove', at: { ...stale, index: 5 } })).rejects.toThrow('has changed since the page was shown');
    expect(order).toEqual([]);
  });

  test('ending an entry that already ended, or cannot be read, is refused: correct it instead', async () => {
    const m = open();
    await expect(m.changeLink(treasurer, 'old.owner', { op: 'end', at: at('old.owner', 'owner', 0), on: '2026-01-01' })).rejects.toThrow('already ended on 2015-05-31');
    await expect(m.changeLink(treasurer, 'broken.links', { op: 'end', at: at('broken.links', 'owner', 0), on: '2026-01-01' })).rejects.toThrow('cannot be read');
  });


  test('unitEntries: every entry naming the unit, with what the page needs, and the share check', async () => {
    const m = open();
    const { entries, shareProblems } = await m.unitEntries(treasurer, '66-00001.000');
    expect(entries.map(e => [e.username, e.type, e.index, e.link?.from ?? e.problem])).toEqual([
      ['broken.links', 'owner', 0, 'broken.links: ownership[0].ownedThrough must be a date YYYY-MM-DD or "current"'],
      ['old.owner', 'owner', 0, '2008-01-10'],
      ['pat.example', 'owner', 0, '2015-06-01'],
      ['sam.example', 'owner', 0, '2015-06-01'],
      ['lee.renter', 'occupant', 0, '2023-02-01'],
      ['moving.in', 'occupant', 0, '2026-11-01']
    ]);
    expect(entries[1].expected).toBe(JSON.stringify((ownershipOf('old.owner') as unknown[])[0]));
    expect(shareProblems).toEqual([]);
  });

  test('roster: each unit with its owners and occupants today, from one read', async () => {
    const m = open();
    const roster = await m.roster(treasurer, ['66-00001.000', '66-00003.000']);
    expect(roster.get('66-00001.000')?.owners.map(o => o.username)).toEqual(['pat.example', 'sam.example']);
    expect(roster.get('66-00001.000')?.occupants.map(o => o.username)).toEqual(['lee.renter']);
    expect(roster.get('66-00003.000')).toEqual({ owners: [], occupants: [] });
  });

  test('without its write side the manager refuses every change', async () => {
    const m = new ResidencyManager({ accommodation: () => undefined });
    await expect(m.changeLink(treasurer, 'admin', { op: 'remove', at: { type: 'owner', index: 0, expected: '' } })).rejects.toThrow('without its write side');
  });
  test('checkEntry: the same refusals changeLink makes, without writing or asking anything', () => {
    const m = open();
    expect(m.checkEntry({ parcel: '66-00001.000', type: 'owner', from: '2026-10-01', to: 'current' })).toBeNull();
    expect(m.checkEntry({ parcel: '66-00001.000', type: 'occupant', from: '2026-10-01', to: '2026-12-31' })).toBeNull();
    expect(m.checkEntry({ parcel: '99-99999.000', type: 'owner', from: '2026-10-01', to: 'current' })).toBe('no accommodation 99-99999.000');
    expect(m.checkEntry({ parcel: '66-00001.000', type: 'occupant', from: '2026-10-01', to: '2026-09-01' })).toContain('before it starts');
    expect(m.checkEntry({ parcel: '66-00001.000', type: 'owner', from: 'soon', to: 'current' })).toContain('must be a date');
    expect(order).toEqual([]);
  });
  test('two changes to one person at the same moment both stand: the list is read inside the write (ngdpbase#2025)', async () => {
    // A stand-in for core's per-account key: one update at a time, each reading the account as stored then.
    let queue = Promise.resolve();
    const m = new ResidencyManager({
      users: async () => structuredClone(users), accommodation: () => SAMPLE_ACCOMMODATIONS[2], today: () => TEST_TODAY,
      changes: {
        host, decide: async () => ({ permit: true, applicable: true, reason: 'test' }), recordAudit: async () => undefined,
        updateUser: (username, update) => {
          const run = queue.then(async () => {
            const fields = await update(structuredClone(users.find(u => u.username === username)!) as Record<string, unknown>);
            await new Promise(r => setTimeout(r, 5));
            if (fields) users = users.map(u => (u.username === username ? { ...u, ...fields } : u));
          });
          queue = run.catch(() => undefined);
          return run;
        }
      }
    });
    const add = (from: string) => m.changeLink(treasurer, 'admin', { op: 'add', link: { parcel: '66-00003.000', type: 'occupant', from, to: 'current' } });
    await Promise.all([add('2026-01-01'), add('2026-02-01')]);
    expect((occupiesOf('admin') as Array<{ startDate: string }>).map(e => e.startDate)).toEqual(['2026-01-01', '2026-02-01']);
  });
  describe('an owner ends an occupant on their own unit (#37)', () => {
    function asOwner() {
      const notices: string[] = [];
      const byId = new Map(SAMPLE_ACCOMMODATIONS.map(u => [u.id, u]));
      const grants: Record<string, string[]> = { ...GRANTS, 'pat.example': ['accommodation-self', 'accommodation-owner-self'], 'kim.both': ['accommodation-self', 'accommodation-owner-self'] };
      const decide = async (c: ActorContext, { action }: { action: string }) => ({ permit: (grants[(c as { username?: string }).username ?? ''] ?? []).includes(action), applicable: true, reason: 'test' });
      const m = new ResidencyManager({
        users: async () => structuredClone(users), accommodation: (id) => byId.get(id), today: () => TEST_TODAY,
        decide, systemContext: (reason) => ({ username: 'system', roles: [], isAuthenticated: true, reason }) as unknown as ActorContext,
        changes: {
          host, decide,
          recordAudit: async (record) => { order.push(`audit:${record.result ?? 'success'}`); audits.push(record); },
          updateUser: async (username, update) => {
            const fields = await update(structuredClone(users.find(u => u.username === username)!) as Record<string, unknown>);
            if (fields) { order.push('write'); users = users.map(u => (u.username === username ? { ...u, ...fields } : u)); }
          },
          notify: async (_t, message) => { order.push('notice'); notices.push(message); }
        }
      });
      return { m, notices };
    }

    test('ends the occupancy, recorded as the owner, and the board is told', async () => {
      const { m, notices } = asOwner();
      expect(await m.changeLink(contextFor('pat.example'), 'lee.renter', { op: 'end', at: at('lee.renter', 'occupant', 0), on: '2026-10-31' })).toEqual({ changed: true });
      expect(occupiesOf('lee.renter')).toEqual([{ roleName: 'occupant', accommodation: '66-00001.000', startDate: '2023-02-01', endDate: '2026-10-31' }]);
      expect(order).toEqual(['audit:success', 'write', 'notice']);
      expect(audits[0]).toMatchObject({ user: 'pat.example', action: 'occupant-end', resource: '66-00001.000' });
      expect(notices).toEqual(["An owner of unit 66-00001.000 ended an occupant's entry."]);
    });

    test.each([
      ['an owner entry', 'pat.example', 'sam.example', 'owner', 0, 'end'],
      ['another unit', 'pat.example', 'kim.both', 'occupant', 0, 'end'],
      ['a remove rather than an end', 'pat.example', 'lee.renter', 'occupant', 0, 'remove'],
      ['an occupant who is no owner', 'lee.renter', 'lee.renter', 'occupant', 0, 'end']
    ] as const)('refuses %s, writing nothing', async (_what, who, target, type, index, op) => {
      const { m } = asOwner();
      const change = op === 'end' ? { op, at: at(target, type, index), on: '2026-10-31' } : { op, at: at(target, type, index) };
      await expect(m.changeLink(contextFor(who), target, change as never)).rejects.toBeInstanceOf(AccommodationRefusedError);
      expect(order).toEqual([]);
    });
  });
});

describe('ResidencyManager.addNewPerson (operator, 2026-10-25)', () => {
  const ADMIN_GRANTS: Record<string, string[]> = { treasurer: ['accommodation-manage', 'user-create'], clerk: ['accommodation-manage'] };
  const LINK = { parcel: '66-00003.000', type: 'owner' as const, from: '2016-11-23', to: 'current', share: 100 };

  function open(options: { entryFails?: boolean } = {}) {
    let users: UserRecord[] = structuredClone(SAMPLE_USERS).map(u => (u.username === 'pat.example' ? { ...u, email: 'pat@example.org' } : u));
    const made: Array<[unknown, Record<string, unknown>]> = [];
    const invited: string[] = [];
    const m = new ResidencyManager({
      users: async () => structuredClone(users),
      accommodation: (id) => SAMPLE_ACCOMMODATIONS.find(u => u.id === id),
      today: () => TEST_TODAY,
      changes: {
        host,
        decide: async (c, { action }) => ({ permit: (ADMIN_GRANTS[(c as { username?: string }).username ?? ''] ?? []).includes(action), applicable: true, reason: 'test' }),
        recordAudit: async () => undefined,
        updateUser: async (username, update) => {
          if (options.entryFails) throw new Error('disk full');
          const fields = await update(structuredClone(users.find(u => u.username === username)!) as Record<string, unknown>);
          if (fields) users = users.map(u => (u.username === username ? { ...u, ...fields } : u));
        },
        createUser: async (ctx, user) => { made.push([ctx, user]); users = [...users, { username: user.username, displayName: user.displayName, ...(user.email ? { email: user.email } : {}) }]; return { username: user.username }; },
        inviteUser: async (_ctx, username) => { invited.push(username); return { outcome: 'sent' }; }
      }
    });
    return { m, made, invited, ownership: (u: string) => users.find(x => x.username === u)?.ownership };
  }

  test('makes the account as the caller, with no password and no invitation, then adds the entry', async () => {
    const t = open();
    expect(await t.m.addNewPerson(treasurer, LINK, { name: 'Matthew K Weis' })).toEqual({ username: 'matthew.k.weis' });
    expect(t.made).toEqual([[treasurer, { username: 'matthew.k.weis', displayName: 'Matthew K Weis' }]]);
    expect(t.invited).toEqual([]);
    expect(t.ownership('matthew.k.weis')).toEqual([{ typeOfGood: '66-00003.000', ownedFrom: '2016-11-23', ownedThrough: 'current', share: 100, period: expect.any(String) }]);
  });

  test('invites only when asked and there is an email', async () => {
    const t = open();
    await t.m.addNewPerson(treasurer, LINK, { name: 'No Mail', invite: true });
    expect(t.invited).toEqual([]);
    expect(await t.m.addNewPerson(treasurer, { ...LINK, parcel: '66-00002.000', share: 50 }, { name: 'Ann Lee', email: 'ann@example.org', invite: true }))
      .toEqual({ username: 'ann.lee', invitation: { outcome: 'sent' } });
    expect(t.invited).toEqual(['ann.lee']);
  });

  test.each([
    [{ name: ' ' }, LINK, 'a new person needs a name'],
    [{ name: 'X Y', email: 'nope' }, LINK, 'nope is not an email address'],
    [{ name: 'X Y', email: 'PAT@example.org' }, LINK, 'pat.example already has the email PAT@example.org'],
    [{ name: 'Pat Example', username: 'pat.example' }, LINK, 'the username pat.example is taken'],
    [{ name: 'X Y' }, { ...LINK, share: Number.NaN }, 'an owner needs a share'],
    [{ name: 'X Y' }, { ...LINK, parcel: '99-99999.000' }, 'no accommodation 99-99999.000']
  ])('refuses %o before anything is made', async (person, link, message) => {
    const t = open();
    await expect(t.m.addNewPerson(treasurer, link, person)).rejects.toThrow(message);
    expect(t.made).toEqual([]);
  });

  test('needs accommodation-manage and user-create; an entry that then fails says the account stays', async () => {
    const t = open();
    await expect(t.m.addNewPerson(contextFor('clerk'), LINK, { name: 'X Y' })).rejects.toMatchObject({ name: 'AccommodationRefusedError', permission: 'user-create' });
    await expect(t.m.addNewPerson(contextFor('board'), LINK, { name: 'X Y' })).rejects.toBeInstanceOf(AccommodationRefusedError);
    expect(t.made).toEqual([]);
    const f = open({ entryFails: true });
    await expect(f.m.addNewPerson(treasurer, LINK, { name: 'X Y' })).rejects.toThrow('the account x.y was made, but the entry was not added');
  });
});
