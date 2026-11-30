/**
 * ResidencyManager — who owns and who lives in each accommodation, and since when.
 * Registered on the engine as 'ResidencyManager'.
 *
 * The links live on the ngdpbase user records, as the extended fields
 * `ownership` (OwnershipInfo) and `occupies` (Role)
 * (https://github.com/jwilleke/ngdpbase-addons/issues/21, unitLinks.ts); this
 * manager is their door. The accommodations themselves, and the billing entries kept on
 * each, are AccommodationManager's; billing() reads them with the owners
 * (https://github.com/jwilleke/ngdpbase/issues/2042).
 *
 * Users are read with the caller's context (a person's, or a job's with its
 * reason), so the read is attributed; the permission decision is made at the
 * door the person reached, a route or plugin (ngdpbase, 2026-10-21).
 *
 * Changes to the links go through changeLink (#28), the enforcement point: it asks the
 * decision point for `accommodation-manage` with the caller's context, refuses a malformed
 * entry with the reason, records `accommodation-manage` before it writes (on-failure refuse),
 * writes the one field through UserManager.updateUser's function form as the caller (one step
 * from read to write per account, ngdpbase#2025), and then asks for the
 * roles job to run, as the caller, so the roles follow the new entries. The job is the one
 * place roles change (#23): it is retried, recorded and reported by the job manager, and it
 * keeps the add-on to its one call of the context-free RoleManager.hasRole (ngdpbase#2018).
 */
import { randomUUID } from 'node:crypto';
import type { ActorContext, AddonHost } from '@jwilleke/ngdpbase-types';
import type { Accommodation } from '../providers/AccommodationProvider.js';
import { AccommodationRefusedError, type AccommodationAuditRecord, type Decide } from './AccommodationManager.js';
import { fieldOf, holdsOn, isIsoDate, localToday, periodProblems, previousDay, readEntries, readLinks, shareProblems, storedEntry, type LinkType, type UnitLink } from './unitLinks.js';
import { contactDetailsFrom, occupantAnswersFrom, OCCUPANT_EDITABLE_FIELDS, OCCUPANT_EDITABLE_TYPES } from './contactDetails.js';
import { billingForForm, convertLegacyBilling, isLegacyBilling, readBilling, type BillingEntry, type BillingForm } from './billing.js';
import { suggestedBilling } from './countyRecord.js';

/** A person on a unit: `username` is the ngdpbase account. */
export interface UnitMember { username: string; name: string; email: string | null }

/** An owner as billing() gives it: their identity @id, never a username, and their share of the unit. */
export interface BillingOwner { '@id': string; share: number }

/** An ownership period as accounting reads it (#43): one stretch of the same owners and shares, one folio. */
export interface OwnershipPeriod { id: string; from: string; through?: string }

/** What billing() gives (ngdpbase#2042): the ownership period billed, where the invoices go, and who owes them. */
export interface Billing { period: OwnershipPeriod; billing: BillingEntry[]; owners: BillingOwner[] }

/** A unit's ownership period with its owners, for accounting's past folios (#43). */
export interface OwnershipPeriodOwners extends OwnershipPeriod { owners: BillingOwner[] }

/** One link of a unit's history, with the person it names. */
export interface UnitHistoryEntry extends UnitMember { type: LinkType; from: string; to: string }

/** The fields this add-on reads from a user record (UserManager.searchUsers()). */
export interface UserRecord {
  username: string;
  displayName?: string;
  email?: string;
  ownership?: unknown;
  occupies?: unknown;
  [key: string]: unknown;
}

/**
 * The ngdpbase roles the facts give (#23), through RoleManager: `holds` reads, `assign` and
 * `remove` change and record the change as the caller.
 */
export interface RoleDoor {
  holds(ctx: ActorContext, username: string, role: LinkType): Promise<boolean>;
  assign(username: string, role: LinkType, ctx: ActorContext): Promise<void>;
  remove(username: string, role: LinkType, ctx: ActorContext): Promise<void>;
}

/**
 * What one reconcile changed, the people it left alone because their entries could not be
 * read, and every change RoleManager refused, with its error.
 */
export interface RoleReconcileResult {
  assigned: Array<{ username: string; role: LinkType }>;
  removed: Array<{ username: string; role: LinkType }>;
  leftAlone: Array<{ username: string; role: LinkType }>;
  failed: Array<{ username: string; role: LinkType; change: 'assign' | 'remove'; error: string }>;
}

/** An entry as the page showed it: its type, its place in the list, and what it held then (JSON). */
export interface EntryRef { type: LinkType; index: number; expected: string }

/**
 * One change to a person's links (#28): add an entry, end a current one on a date, correct
 * one (a malformed one too: that is how it is fixed), or remove one entered by mistake.
 */
export type LinkChange =
  | { op: 'add'; link: UnitLink }
  | { op: 'end'; at: EntryRef; on: string }
  | { op: 'correct'; at: EntryRef; link: UnitLink }
  | { op: 'remove'; at: EntryRef };

/** A change refused before anything was written, with the reason an admin can act on. */
export class LinkChangeRefusedError extends Error {
  override readonly name = 'LinkChangeRefusedError';
}

/**
 * Whether changeLink changed anything (a correction to what is already there changes nothing),
 * and for an added entry where it is, so a caller can end or remove it later (#33's undo).
 */
export interface LinkChangeResult { changed: boolean; at?: EntryRef }

/** Every entry naming one unit, with the person it is on, as the admin page shows it. */
export interface UnitEntry extends UnitMember { type: LinkType; index: number; expected: string; link?: UnitLink; problem?: string }

/** The write side (#28). Without it the manager only reads. */
export interface ResidencyChanges {
  /** ngdpbase's decision point. */
  decide: Decide;
  /** ngdpbase's recordAuditEvent for this add-on; throws when a refuse event cannot be written. */
  recordAudit: (record: AccommodationAuditRecord) => Promise<void>;
  /** ngdpbase's host: actorOf and the audit event names. */
  host: Pick<AddonHost, 'actorOf' | 'addonAuditEventName'>;
  /**
   * UserManager.updateUser's function form, as the caller: `update` gets the account as it is now,
   * inside the account's own key, and returns the fields to write, or undefined for none.
   */
  updateUser: (username: string, update: (current: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>, ctx: ActorContext) => Promise<unknown>;
  /**
   * UserManager.createUser with no password, once a door here has decided: under the system context
   * for an owner's occupant (#37), as the admin for the admin page's new person.
   */
  createUser?: (ctx: ActorContext, user: { username: string; email?: string; displayName: string }) => Promise<{ username: string }>;
  /** AuthManager.inviteUser, under the system context: 'sent', or why nothing was sent. */
  inviteUser?: (systemCtx: ActorContext, username: string) => Promise<{ outcome: string; reason?: string }>;
  /**
   * AccommodationManager's write of the unit's billing entries, under the system context with a
   * reason naming the caller. The caller's own decision and record come
   * first, in this manager.
   */
  writeBilling?: (systemCtx: ActorContext, id: string, billing: BillingEntry[]) => Promise<void>;
  /** Tell the holders of `accommodation-notices` (#38). Must not throw. */
  notify?: (title: string, message: string) => Promise<void>;
  /**
   * After a change is saved: start the roles job as the caller, so the roles follow it now
   * rather than at the next daily run. Absent, the daily run is when they follow. It must
   * not throw: a job that could not start is the job manager's to report.
   */
  followRoles?: (ctx: ActorContext) => Promise<void>;
}

/**
 * One of a resident's own units (#36), as their page shows it: only what the viewer may see.
 * Co-owners' and occupants' names; occupants' emails and the billing entries only to an owner.
 */
export interface OwnUnit {
  id: string;
  /** How the viewer holds it today: owner, occupant, or both. */
  as: LinkType[];
  owners: Array<{ name: string }>;
  /** To an owner, each occupant's entry too, so the owner can end it (#37). */
  occupants: Array<{ name: string; email?: string; entry?: { username: string; at: EntryRef }; details?: Record<string, string> }>;
  /** To an owner, the current owners by name with their shares (#40). */
  ownerShares?: Array<{ name: string; share: number }>;
  /** To an owner, where the unit's invoices go, as the form shows it, to change it (ngdpbase#2042). */
  billing?: BillingForm;
}

/** core's IdentityManager, under the system context once a door has decided (#37). */
export interface IdentityDoor {
  /** The user's own identity record: its id and contactPoint entries; null when there is none. */
  find: (systemCtx: ActorContext, username: string) => Promise<{ id: string; contactPoint?: unknown[] } | null>;
  update: (systemCtx: ActorContext, id: string, patch: Record<string, unknown>) => Promise<unknown>;
  /**
   * IdentityManager.identityIdOf (ngdpbase 5.34.0, #2041): the user's identity @id, or null when
   * there is no account or the identity store cannot answer. Absent, audit rows carry the name.
   */
  idOf?: (ctx: ActorContext, username: string) => Promise<string | null>;
}

/** core's review door (host.reviews, ngdpbase#2072): files an owner's request for the Board to decide. */
export interface ReviewDoor {
  fileRequest: (ctx: ActorContext, input: { kind: string; subject: string; summary: string; details: Record<string, string | number | boolean | null>; decidePermission: string; handlerId: string }) => Promise<{ id: string }>;
}

/** The kind and handler of an owner's request to change the owners (#40). */
export const OWNERSHIP_REQUEST = 'accommodation.ownership-change';

export interface ResidencyManagerOptions {
  /** core's review door, for an owner's request to change the owners (#40). */
  reviews?: ReviewDoor;
  /** core's IdentityManager: occupants' contact details for an owner (#37). */
  identities?: IdentityDoor;
  /** ngdpbase's decision point, for a resident's own reads (#36). */
  decide?: Decide;
  /** host.systemContext: the reads a resident's page needs, made once the door has decided (#36). */
  systemContext?: (reason: string) => ActorContext;
  /** Every user record, active or not, read as the caller (UserManager.searchUsers); absent means no users. */
  users?: (ctx: ActorContext) => Promise<UserRecord[]>;
  /** An accommodation by its parcel: AccommodationManager.get. */
  accommodation: (id: string) => Accommodation | undefined;
  /** Today's date, YYYY-MM-DD; the server's local date unless a test gives one. */
  today?: () => string;
  changes?: ResidencyChanges;
}

/** How a person is shown: their display name, else their username; their email when they have one. */
function memberOf(u: UserRecord): UnitMember {
  return {
    username: u.username,
    name: typeof u.displayName === 'string' && u.displayName !== '' ? u.displayName : u.username,
    email: typeof u.email === 'string' && u.email !== '' ? u.email : null
  };
}

/** The unit a stored entry names, read or not; undefined when it names none. */
function parcelOf(raw: unknown, type: LinkType): string | undefined {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[type === 'owner' ? 'typeOfGood' : 'accommodation'] : undefined;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A username made from a person's name: its words, lower case, joined with dots ("Matthew K Weis" is matthew.k.weis). */
function usernameFrom(name: string): string {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('.');
}

/** An ownership period's id and dates (#43): from its earliest start; `through` only once every entry has ended. */
function periodOf(id: string, links: UnitLink[]): OwnershipPeriod {
  const from = links.map(l => l.from).sort()[0] ?? '';
  const ended = links.length > 0 && links.every(l => l.to !== 'current');
  return { id, from, ...(ended ? { through: links.map(l => l.to).sort().pop() as string } : {}) };
}

/**
 * A new person's name, email and username, checked before anything is made: a name, a well-formed
 * email if one is given and on no other account, and a username (given, else made from the name)
 * free to use.
 */
function checkNewPerson(users: UserRecord[], person: { name: string; email?: string; username?: string }): { name: string; email: string; username: string } {
  const name = person.name.trim();
  if (!name) throw new LinkChangeRefusedError('a new person needs a name');
  const email = (person.email ?? '').trim();
  if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) throw new LinkChangeRefusedError(`${email} is not an email address`);
  const holder = email ? users.find(u => (u.email ?? '').trim().toLowerCase() === email.toLowerCase()) : undefined;
  if (holder) throw new LinkChangeRefusedError(`${holder.username} already has the email ${email}; choose them under Person instead`);
  const username = (person.username ?? '').trim() || usernameFrom(name);
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(username)) throw new LinkChangeRefusedError(`give a username for ${name} (letters, digits, . _ -)`);
  if (users.some(u => u.username.toLowerCase() === username.toLowerCase())) {
    throw new LinkChangeRefusedError(`the username ${username} is taken; choose that person under Person, or give another username`);
  }
  return { name, email, username };
}

/** The names of the fields `entry` gives a different value from `raw`, sorted. */
function changedKeys(raw: unknown, entry: Record<string, unknown>): string[] {
  const before = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return Object.keys(entry).filter(k => JSON.stringify(before[k]) !== JSON.stringify(entry[k])).sort();
}

export default class ResidencyManager {
  private readonly users: (ctx: ActorContext) => Promise<UserRecord[]>;
  private readonly accommodation: (id: string) => Accommodation | undefined;
  private readonly today: () => string;
  private readonly changes: ResidencyChanges | undefined;
  private readonly decide: Decide | undefined;
  private readonly identities: IdentityDoor | undefined;
  private readonly reviews: ReviewDoor | undefined;
  private readonly systemContext: ((reason: string) => ActorContext) | undefined;

  constructor(options: ResidencyManagerOptions) {
    this.decide = options.decide;
    this.reviews = options.reviews;
    this.identities = options.identities;
    this.systemContext = options.systemContext;
    this.users = options.users ?? (() => Promise.resolve([]));
    this.accommodation = options.accommodation;
    this.today = options.today ?? (() => localToday());
    this.changes = options.changes;
  }

  /** Every well-formed link to the unit, with the person it names. Malformed links are left out (see linkProblems). */
  private async linksTo(ctx: ActorContext, id: string): Promise<Array<{ user: UserRecord; link: UnitLink }>> {
    const found: Array<{ user: UserRecord; link: UnitLink }> = [];
    for (const user of await this.users(ctx)) {
      for (const link of readLinks(user).links) {
        if (link.parcel === id) found.push({ user, link });
      }
    }
    return found;
  }

  /**
   * The owner of an audited change, by identity @id with the username beside it (#2042):
   * `metadata.owner` and `metadata.ownerUser`. The lookup runs under the system context when
   * there is one; no account, no door, or a store that cannot answer leaves the name in `owner`,
   * and never fails the change.
   */
  private async ownerMetadata(ctx: ActorContext, username: string): Promise<{ owner: string; ownerUser: string }> {
    let id: string | null = null;
    try {
      id = (await this.identities?.idOf?.(this.systemContext?.('accommodation: identity @id of an audited owner (#2042)') ?? ctx, username)) ?? null;
    } catch {
      id = null;
    }
    return { owner: id ?? username, ownerUser: username };
  }

  /** The people with a link of that type holding on the date, ordered by username. */
  private async members(ctx: ActorContext, id: string, type: LinkType, on?: string): Promise<UnitMember[]> {
    const date = on ?? this.today();
    if (!isIsoDate(date)) throw new Error(`not a date YYYY-MM-DD: ${date}`);
    const seen = new Map<string, UnitMember>();
    for (const { user, link } of await this.linksTo(ctx, id)) {
      if (link.type === type && holdsOn(link, date)) seen.set(user.username, memberOf(user));
    }
    return [...seen.values()].sort((a, b) => a.username.localeCompare(b.username));
  }

  /**
   * A unit's owners on a date (today unless `on` is given), ordered by
   * username. `ctx` is the caller's: the person's, or a job's with its reason.
   */
  async owners(ctx: ActorContext, id: string, options: { on?: string } = {}): Promise<UnitMember[]> {
    return this.members(ctx, id, 'owner', options.on);
  }

  /**
   * The unit's invoices on a date (today unless `on` is given), ngdpbase#2042: `billing`, where they
   * go (the entries kept on the unit; every unit must have them), and `owners`, who owes them:
   * each current owner by identity @id with their share, ordered by @id. Accounting reads names through
   * IdentityManager; none are copied here. Throws, naming the unit, rather than bill wrongly: no
   * owner, owner shares or billing shares that do not add up to 100, no billing entries, or an owner
   * with no identity record.
   *
   * The door for anyone outside this manager, accounting's invoice job included: it decides
   * `accommodation-billing-read` with the caller's context, then reads the owners it needs under
   * the system context with a reason naming the caller and unit, and returns only billing fields
   * (asked by ngdpbase core for accounting, 2026-10-25). A job with no roles needs no search-user.
   */
  async billing(ctx: ActorContext, id: string, options: { on?: string } = {}): Promise<Billing> {
    if (!this.decide || !this.systemContext) throw new Error('ResidencyManager was started without its decision point');
    const decision = await this.decide(ctx, { action: 'accommodation-billing-read' });
    if (!decision.permit) throw new AccommodationRefusedError('accommodation-billing-read', decision);
    return this.billingOf(this.systemContext(`accommodation: billing of unit ${id}, for ${ctx.username ?? 'unknown'}`), id, options);
  }

  /** billing() once the door has decided: read as the context given (the system's). */
  private async billingOf(ctx: ActorContext, id: string, options: { on?: string } = {}): Promise<Billing> {
    if (!this.identities) throw new Error('ResidencyManager was started without its identity door');
    const date = options.on ?? this.today();
    const held = (await this.linksTo(ctx, id)).filter(({ link }) => link.type === 'owner' && holdsOn(link, date));
    if (held.length === 0) throw new Error(`unit ${id}: no current owner to bill`);
    const total = held.reduce((t, { link }) => t + (link.share ?? 0), 0);
    if (Math.abs(total - 100) > 1e-9) throw new Error(`unit ${id}: owner shares add up to ${total}%, not 100%`);
    const ids = new Set(held.map(({ link }) => link.period ?? ''));
    if (ids.size !== 1 || ids.has('')) throw new Error(`unit ${id}: the owners on ${date} are not in one ownership period`);
    const periodId = [...ids][0];
    const billing = this.billingEntries(id);
    const owners = new Map<string, number>();
    for (const { user, link } of held) {
      const identity = await this.identities.find(ctx, user.username);
      if (!identity) throw new Error(`unit ${id}: an owner has no identity record`);
      owners.set(identity.id, (owners.get(identity.id) ?? 0) + (link.share ?? 0));
    }
    const period = periodOf(periodId, (await this.linksTo(ctx, id)).filter(({ link }) => link.type === 'owner' && link.period === periodId).map(({ link }) => link));
    return { period, billing, owners: [...owners].sort(([a], [b]) => a.localeCompare(b)).map(([at, share]) => ({ '@id': at, share })) };
  }

  /**
   * Every ownership period of the unit (#43), oldest first, with its owners by identity @id and
   * their shares: accounting's folios, a past owner's included. The same door as billing():
   * `accommodation-billing-read`, decided with the caller, then read under the system context.
   */
  async ownershipPeriods(ctx: ActorContext, id: string): Promise<OwnershipPeriodOwners[]> {
    if (!this.decide || !this.systemContext || !this.identities) throw new Error('ResidencyManager was started without its decision point');
    const decision = await this.decide(ctx, { action: 'accommodation-billing-read' });
    if (!decision.permit) throw new AccommodationRefusedError('accommodation-billing-read', decision);
    const system = this.systemContext(`accommodation: ownership periods of unit ${id}, for ${ctx.username ?? 'unknown'}`);
    const byPeriod = new Map<string, Array<{ user: UserRecord; link: UnitLink }>>();
    for (const held of (await this.linksTo(system, id)).filter(({ link }) => link.type === 'owner' && link.period)) {
      byPeriod.set(held.link.period as string, [...(byPeriod.get(held.link.period as string) ?? []), held]);
    }
    const periods: OwnershipPeriodOwners[] = [];
    for (const [periodId, entries] of byPeriod) {
      const owners: BillingOwner[] = [];
      for (const { user, link } of entries) {
        const identity = await this.identities.find(system, user.username);
        if (!identity) throw new Error(`unit ${id}: an owner has no identity record`);
        owners.push({ '@id': identity.id, share: link.share ?? 0 });
      }
      periods.push({ ...periodOf(periodId, entries.map(e => e.link)), owners: owners.sort((a, b) => a['@id'].localeCompare(b['@id'])) });
    }
    return periods.sort((a, b) => a.from.localeCompare(b.from) || a.id.localeCompare(b.id));
  }

  /**
   * The units that cannot be billed for where their invoices go: no billing entries, or entries that
   * do not read (ngdpbase#2042). For the treasurer to fix before a dues run, not at it.
   */
  withoutBilling(ids: string[]): string[] {
    return ids.filter(id => {
      try { return !readBilling(id, this.accommodation(id)?.billing); } catch { return true; }
    });
  }

  /** Where the unit's invoices go: its billing entries. Throws when it has none, or they do not read. */
  private billingEntries(id: string): BillingEntry[] {
    const stored = readBilling(id, this.accommodation(id)?.billing);
    if (!stored) throw new Error(`unit ${id}: no billing address; an owner or the treasurer sets one`);
    return stored;
  }

  /** The people living in the unit on a date (today unless `on` is given); never billed. */
  async occupants(ctx: ActorContext, id: string, options: { on?: string } = {}): Promise<UnitMember[]> {
    return this.members(ctx, id, 'occupant', options.on);
  }

  /** Every owner and occupant the unit has had, past and present, oldest first. */
  async history(ctx: ActorContext, id: string): Promise<UnitHistoryEntry[]> {
    return (await this.linksTo(ctx, id))
      .map(({ user, link }) => ({ ...memberOf(user), type: link.type, from: link.from, to: link.to }))
      .sort((a, b) => a.from.localeCompare(b.from) || a.username.localeCompare(b.username) || a.type.localeCompare(b.type));
  }

  /**
   * The units among `ids` with no owner on a date (today unless `on` is given), worked out
   * from the dated links whenever asked: nothing is stored or scheduled (operator, 2026-10-23).
   */
  async withoutOwner(ctx: ActorContext, ids: string[], options: { on?: string } = {}): Promise<string[]> {
    const date = options.on ?? this.today();
    if (!isIsoDate(date)) throw new Error(`not a date YYYY-MM-DD: ${date}`);
    const owned = new Set<string>();
    for (const user of await this.users(ctx)) {
      for (const link of readLinks(user).links) {
        if (link.type === 'owner' && holdsOn(link, date)) owned.add(link.parcel);
      }
    }
    return ids.filter(id => !owned.has(id));
  }

  /**
   * Make the `owner` and `occupant` roles follow the facts (#23): a person holds `owner`
   * while any of their ownership entries is current today, and `occupant` while any of
   * their occupancy entries is; otherwise they lose it. A role is never taken away while
   * any of that person's entries for it cannot be read: it is left as it is, never guessed
   * (linkProblems names the entry).
   * Each change goes through `roles` as the caller, which records it. A change RoleManager
   * refuses (it throws on any failure, ngdpbase#2015) is listed in `failed` with its error,
   * and the rest still run, so one person's problem never holds up everyone else's roles.
   */
  async reconcileRoles(ctx: ActorContext, roles: RoleDoor): Promise<RoleReconcileResult> {
    const today = this.today();
    const result: RoleReconcileResult = { assigned: [], removed: [], leftAlone: [], failed: [] };
    const users = [...await this.users(ctx)].sort((a, b) => a.username.localeCompare(b.username));
    for (const user of users) {
      const { links, unreadable } = readLinks(user);
      for (const role of ['owner', 'occupant'] as const) {
        const should = links.some(l => l.type === role && holdsOn(l, today));
        const has = await roles.holds(ctx, user.username, role);
        if (should === has) continue;
        if (!should && unreadable.includes(role)) { result.leftAlone.push({ username: user.username, role }); continue; }
        const change = should ? 'assign' : 'remove';
        try {
          await roles[change](user.username, role, ctx);
          (should ? result.assigned : result.removed).push({ username: user.username, role });
        } catch (err) {
          result.failed.push({ username: user.username, role, change, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    return result;
  }

  /**
   * The units the caller holds a current ownership or occupies entry for, today (#36). The door
   * decides first, with the caller's context: `accommodation-self`, which the roles `owner` and
   * `occupant` hold (#60), and then the caller's own current entries, which are the only units returned.
   * Only then are the other people read, under the system context with a reason naming the caller
   * (settled with ngdpbase core, 2026-10-25), and only the fields the viewer may see are returned.
   */
  async ownUnits(ctx: ActorContext): Promise<OwnUnit[]> {
    if (!this.decide || !this.systemContext) throw new Error('ResidencyManager was started without its decision point');
    const decision = await this.decide(ctx, { action: 'accommodation-self' });
    if (!decision.permit) throw new AccommodationRefusedError('accommodation-self', decision);
    const me = ctx.username;
    if (!me) return [];
    const system = this.systemContext(`accommodation: own units and their residents, for ${me}`);
    const users = [...await this.users(system)].sort((a, b) => a.username.localeCompare(b.username));
    const self = users.find(u => u.username === me);
    if (!self) return [];
    const today = this.today();
    const held = readLinks(self).links.filter(l => holdsOn(l, today));
    const ids = [...new Set(held.map(l => l.parcel))].sort();
    const result: OwnUnit[] = [];
    for (const id of ids) {
      const as = (['owner', 'occupant'] as const).filter(t => held.some(l => l.parcel === id && l.type === t));
      const holding = (type: LinkType): UnitMember[] => users
        .filter(u => readLinks(u).links.some(l => l.parcel === id && l.type === type && holdsOn(l, today)))
        .map(memberOf);
      const isOwner = as.includes('owner');
      const unit: OwnUnit = {
        id, as,
        owners: holding('owner').map(o => ({ name: o.name })),
        // To an owner, each owner's share, to ask for a change of owners (#40).
        ...(as.includes('owner') ? { ownerShares: users.flatMap(u => readLinks(u).links
          .filter(l => l.parcel === id && l.type === 'owner' && holdsOn(l, today))
          .map(l => ({ name: memberOf(u).name, share: l.share ?? 0 }))) } : {}),
        occupants: users.flatMap(u => readEntries(u).entries
          .filter(e => e.link && e.link.parcel === id && e.link.type === 'occupant' && holdsOn(e.link, today))
          .map(e => {
            const o = memberOf(u);
            return {
              name: o.name,
              ...(isOwner && o.email ? { email: o.email } : {}),
              ...(isOwner ? { entry: { username: u.username, at: { type: 'occupant' as const, index: e.index, expected: JSON.stringify(e.raw) } } } : {})
            };
          }))
      };
      if (isOwner && this.identities) {
        // An owner sees the occupants' contact details, to change them (#37).
        for (const o of unit.occupants) {
          if (!o.entry) continue;
          const person = await this.identities.find(system, o.entry.username);
          o.details = occupantAnswersFrom(person?.contactPoint);
        }
      }
      if (isOwner) {
        // As the form shows it: what is stored, with what is wrong; a suggestion when there is none.
        const accommodation = this.accommodation(id);
        unit.billing = billingForForm(accommodation, suggestedBilling(accommodation));
      }
      result.push(unit);
    }
    return result;
  }

  /**
   * Sets where the unit's invoices go (ngdpbase#2042; operator, 2026-10-25): the whole list of
   * billing entries, each a free-form address and a share; a unit must keep at least one. The treasurer (`accommodation-manage`) may, and so may any current owner of the unit
   * (`accommodation-self` and `accommodation-owner-self`, #60), with the same rights. Checked before anything is written. Recorded as
   * `accommodation-billing-update` under the caller first (on-failure refuse; counts, never the
   * addresses), then written by AccommodationManager under the system context with a reason naming
   * the caller, then the holders of `accommodation-notices` are told.
   */
  async setBilling(ctx: ActorContext, id: string, entries: unknown[]): Promise<void> {
    const changes = this.changes;
    if (!changes?.writeBilling || !this.decide || !this.systemContext) throw new Error('ResidencyManager was started without its billing door');
    let by: 'treasurer' | 'owner' = 'treasurer';
    if (!(await this.decide(ctx, { action: 'accommodation-manage' })).permit) {
      for (const action of ['accommodation-self', 'accommodation-owner-self']) {
        const decision = await this.decide(ctx, { action });
        if (!decision.permit) throw new AccommodationRefusedError(action, decision);
      }
      by = 'owner';
    }
    const me = ctx.username ?? '';
    if (!this.accommodation(id)) throw new LinkChangeRefusedError(`no accommodation ${id}`);
    const system = this.systemContext(`accommodation: billing entries of unit ${id}, set by ${by} ${me}`);
    if (by === 'owner' && !(await this.owners(system, id)).some(o => o.username === me)) {
      throw new LinkChangeRefusedError(`you are not a current owner of unit ${id}`);
    }
    let next: BillingEntry[];
    try {
      if (entries.length === 0) throw new Error('a unit must have at least one billing address');
      next = readBilling(id, entries) ?? [];
    } catch (err) {
      throw new LinkChangeRefusedError(err instanceof Error ? err.message : String(err));
    }

    const { metadata: whoMetadata, ...who } = changes.host.actorOf(ctx);
    const record = (result: 'success' | 'failure', reason?: string): AccommodationAuditRecord => ({
      eventType: changes.host.addonAuditEventName('accommodation-billing-update'),
      ...who, result,
      action: 'billing-set', severity: 'medium', resource: id, resourceType: 'accommodation',
      // counts, never the addresses
      metadata: { ...whoMetadata, by, entries: next.length, fields: ['billing'], ...(reason ? { reason } : {}) }
    });
    await changes.recordAudit(record('success'));
    try {
      await changes.writeBilling(system, id, next);
    } catch (err) {
      await changes.recordAudit(record('failure', err instanceof Error ? err.message : String(err))).catch(() => undefined);
      throw err;
    }
    await changes.notify?.('Billing changed', by === 'owner'
      ? `An owner of unit ${id} changed where its invoices go.`
      : `The treasurer changed where the invoices of unit ${id} go.`);
  }

  /**
   * Billing kept in the earlier shape (owners named in `to`, a structured address) becomes billing
   * entries, once at start-up (ngdpbase#2042), under the system context given: each unit in its own
   * write. A unit naming a username with no account is left as it is and returned in `untouched`.
   */
  async convertBilling(systemCtx: ActorContext, ids: string[]): Promise<{ converted: number; untouched: string[] }> {
    const legacy = ids.filter(id => isLegacyBilling(this.accommodation(id)?.billing));
    if (legacy.length === 0) return { converted: 0, untouched: [] };
    const writeBilling = this.changes?.writeBilling;
    if (!writeBilling) throw new Error('ResidencyManager was started without its billing door');
    const names = new Map((await this.users(systemCtx)).map(u => [u.username, memberOf(u).name]));
    const untouched: string[] = [];
    let converted = 0;
    for (const id of legacy) {
      const out = convertLegacyBilling(this.accommodation(id)?.billing as unknown[], u => names.get(u));
      if ('missing' in out) { untouched.push(id); continue; }
      await writeBilling(systemCtx, id, out.billing as BillingEntry[]);
      converted++;
    }
    return { converted, untouched };
  }

  /** The Occupancy information form's answers as identity-record fields: the one mapping (contactDetails.ts). */
  contactDetails(answers: Record<string, unknown>): ReturnType<typeof contactDetailsFrom> {
    return contactDetailsFrom(answers);
  }

  /**
   * An owner changes their occupant's phones, work details and emergency contact (#37; operator,
   * 2026-10-22: it applies at once, with a notice to the reviewers). The door decides with the
   * owner's context: `accommodation-self` and `accommodation-owner-self` (#60), the caller a
   * current owner of the unit, the person a current occupant of it, and only those fields; never
   * the occupant's name, email or home address. Recorded as `accommodation-occupant-update` under the owner first (on-failure refuse;
   * names, never values), then the occupant's identity record is written by core's IdentityManager
   * under the system context with a reason naming the owner, unit and occupant (settled with
   * ngdpbase core, 2026-10-25), then the holders of `accommodation-notices` are told. The kinds an
   * owner may change are replaced as given; a blank answer clears that kind, and other kinds stay.
   */
  async updateOccupantDetails(ctx: ActorContext, id: string, occupant: string, answers: Record<string, unknown>): Promise<void> {
    const changes = this.changes;
    if (!changes || !this.identities || !this.decide || !this.systemContext) throw new Error('ResidencyManager was started without its identity door');
    for (const action of ['accommodation-self', 'accommodation-owner-self']) {
      const decision = await this.decide(ctx, { action });
      if (!decision.permit) throw new AccommodationRefusedError(action, decision);
    }
    const me = ctx.username ?? '';
    if (!this.accommodation(id)) throw new LinkChangeRefusedError(`no accommodation ${id}`);
    const system = this.systemContext(`accommodation: ${me}, an owner of unit ${id}, changes the contact details of its occupant ${occupant}`);
    if (!(await this.owners(system, id)).some(o => o.username === me)) throw new LinkChangeRefusedError(`you are not a current owner of unit ${id}`);
    const target = (await this.occupants(system, id)).find(o => o.username === occupant);
    if (!target) throw new LinkChangeRefusedError(`${occupant} is not a current occupant of unit ${id}`);
    const unknown = Object.keys(answers).filter(k => !(OCCUPANT_EDITABLE_FIELDS as readonly string[]).includes(k));
    if (unknown.length > 0) throw new LinkChangeRefusedError(`an owner may not change ${unknown.sort().join(', ')}`);
    const person = await this.identities.find(system, occupant);
    if (!person) throw new LinkChangeRefusedError(`${occupant} has no identity record to hold the details`);

    const given = contactDetailsFrom(Object.fromEntries(OCCUPANT_EDITABLE_FIELDS.map(f => [f, answers[f] ?? ''])));
    const editable = new Set<string>(OCCUPANT_EDITABLE_TYPES);
    const kept = (person.contactPoint ?? []).filter(c => !editable.has(String((c as Record<string, unknown>)['contactType'])));
    const answered = OCCUPANT_EDITABLE_FIELDS.filter(f => typeof answers[f] === 'string' && (answers[f] as string).trim() !== '');

    const { metadata: whoMetadata, ...who } = changes.host.actorOf(ctx);
    const record = (result: 'success' | 'failure', reason?: string): AccommodationAuditRecord => ({
      eventType: changes.host.addonAuditEventName('accommodation-occupant-update'),
      ...who, result,
      action: 'occupant-details-set', severity: 'medium', resource: id, resourceType: 'accommodation',
      // names, never values
      metadata: { ...whoMetadata, occupant, owner: person.id, ownerUser: occupant, fields: [...answered], ...(reason ? { reason } : {}) }
    });
    await changes.recordAudit(record('success'));
    try {
      await this.identities.update(system, person.id, { contactPoint: [...kept, ...given.contactPoint] });
    } catch (err) {
      await changes.recordAudit(record('failure', err instanceof Error ? err.message : String(err))).catch(() => undefined);
      throw err;
    }
    await changes.notify?.('Occupant details changed by an owner', `An owner of unit ${id} changed an occupant's contact details.`);
  }

  /**
   * A signed-in owner adds an occupant to their unit (#37; operator, 2026-10-25: no approval, also
   * for someone with no account). The door decides with the owner's context: `accommodation-self`,
   * `accommodation-owner-self` (#60) and a current owner of the unit, for an occupies entry on that
   * unit only. The account is found by email; more than one is never guessed, and with none the owner names a username for a new
   * one. Recorded as `accommodation-occupant-add` under the owner first (on-failure refuse; names,
   * never values). A new account is then made with no password and invited, under the system
   * context with a reason naming the owner and unit; the entry is added through changeLink as the
   * owner; and the holders of `accommodation-notices` are told. If a later step fails, a new
   * account stays, and adding again finds it.
   */
  async addOccupant(ctx: ActorContext, id: string, person: { email: string; name: string; username?: string; from: string; to?: string }):
    Promise<{ username: string; created: boolean; invitation?: { outcome: string; reason?: string } }> {
    const changes = this.changes;
    if (!changes?.createUser || !changes.inviteUser || !this.decide || !this.systemContext) throw new Error('ResidencyManager was started without its account door');
    for (const action of ['accommodation-self', 'accommodation-owner-self']) {
      const decision = await this.decide(ctx, { action });
      if (!decision.permit) throw new AccommodationRefusedError(action, decision);
    }
    const me = ctx.username ?? '';
    const system = this.systemContext(`accommodation: ${me}, an owner of unit ${id}, adds an occupant`);
    if (!this.accommodation(id)) throw new LinkChangeRefusedError(`no accommodation ${id}`);
    if (!(await this.owners(system, id)).some(o => o.username === me)) throw new LinkChangeRefusedError(`you are not a current owner of unit ${id}`);
    const email = person.email.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new LinkChangeRefusedError('an occupant needs an email address');
    const entry = { parcel: id, type: 'occupant' as const, from: person.from, to: person.to?.trim() || 'current' };
    const problem = this.checkEntry(entry);
    if (problem) throw new LinkChangeRefusedError(problem);

    const matches = (await this.users(system)).filter(u => (u.email ?? '').trim().toLowerCase() === email.toLowerCase());
    if (matches.length > 1) throw new LinkChangeRefusedError(`more than one account has the email ${email}; ask an administrator`);
    const username = matches.length === 1 ? matches[0].username : (person.username ?? '').trim();
    if (matches.length === 0 && !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(username)) {
      throw new LinkChangeRefusedError(`no account has the email ${email}; give a username for a new one (letters, digits, . _ -)`);
    }

    const ownerOf = await this.ownerMetadata(ctx, username);
    const { metadata: whoMetadata, ...who } = changes.host.actorOf(ctx);
    const record = (result: 'success' | 'failure', reason?: string): AccommodationAuditRecord => ({
      eventType: changes.host.addonAuditEventName('accommodation-occupant-add'),
      ...who, result,
      action: 'occupant-add', severity: 'medium', resource: id, resourceType: 'accommodation',
      metadata: { ...whoMetadata, occupant: username, ...ownerOf, newAccount: matches.length === 0, ...(reason ? { reason } : {}) }
    });
    await changes.recordAudit(record('success'));
    const failed = async (reason: string, err: unknown): Promise<never> => {
      await changes.recordAudit(record('failure', reason)).catch(() => undefined);
      throw err;
    };

    let invitation: { outcome: string; reason?: string } | undefined;
    if (matches.length === 0) {
      try {
        await changes.createUser(system, { username, email, displayName: person.name.trim() || username });
        invitation = await changes.inviteUser(system, username);
      } catch (err) {
        return failed(`the account ${username} was not made: ${err instanceof Error ? err.message : String(err)}`, err);
      }
    }
    try {
      await this.changeLink(ctx, username, { op: 'add', link: entry });
    } catch (err) {
      const still = matches.length === 0 ? `; the new account ${username} stays, and adding again finds it` : '';
      return failed(`the occupancy was not added${still}: ${err instanceof Error ? err.message : String(err)}`, err);
    }
    await changes.notify?.('Occupant added by an owner', `An owner of unit ${id} added an occupant${matches.length === 0 ? ' with a new account' : ''}.`);
    return { username, created: matches.length === 0, ...(invitation ? { invitation } : {}) };
  }

  /**
   * The admin page adds an owner or occupant who has no account yet (operator, 2026-10-25), in one
   * save: the account is made with no password, then the entry is added. Decided with the caller's
   * context: `accommodation-manage`, then `user-create` for the account (core's UserManager leaves
   * that to its caller, and records the account itself). Everything is checked before anything is
   * written: a name, a well-formed email if one is given (none already on an account), a username
   * free to use (given, else made from the name), and the entry. An invitation goes only when asked
   * and there is an email. The entry is added through changeLink as the caller, recorded there. If
   * the entry then fails, the account stays, and choosing it adds the entry.
   */
  async addNewPerson(ctx: ActorContext, link: UnitLink, person: { name: string; email?: string; username?: string; invite?: boolean }):
    Promise<{ username: string; invitation?: { outcome: string; reason?: string } }> {
    const changes = this.changes;
    if (!changes?.createUser || !changes.inviteUser) throw new Error('ResidencyManager was started without its account door');
    for (const action of ['accommodation-manage', 'user-create']) {
      const decision = await changes.decide(ctx, { action });
      if (!decision.permit) throw new AccommodationRefusedError(action, decision);
    }
    const problem = this.checkEntry(link);
    if (problem) throw new LinkChangeRefusedError(problem);
    if (link.type === 'owner' && !(typeof link.share === 'number' && link.share > 0 && link.share <= 100)) {
      throw new LinkChangeRefusedError('an owner needs a share, a percent above 0 and at most 100');
    }
    const { name, email, username } = checkNewPerson(await this.users(ctx), person);

    await changes.createUser(ctx, { username, ...(email ? { email } : {}), displayName: name });
    const invitation = person.invite && email ? await changes.inviteUser(ctx, username) : undefined;
    try {
      await this.changeLink(ctx, username, { op: 'add', link });
    } catch (err) {
      throw new LinkChangeRefusedError(`the account ${username} was made, but the entry was not added (${err instanceof Error ? err.message : String(err)}); choose ${username} under Person to add it`);
    }
    return { username, ...(invitation ? { invitation } : {}) };
  }

  /**
   * The ownership really changed (#43; operator, 2026-10-26): a sale, an owner added or removed, a
   * transfer on death, or new shares. From `on`, the unit's owners are exactly `owners`, in a new
   * ownership period, so accounting bills them on a new folio. Needs `accommodation-manage` (an
   * approved owner's request runs it as the system, applyOwnershipRequest), and
   * `user-create` when someone new is named (made with no password; invited only when asked and
   * they have an email). Everything is checked before anything is written: a date after the current
   * period began, shares that add up to 100, each person once. Then any new accounts are made, every
   * current owner's entry ends the day before `on`, and the new entries are added, each through
   * changeLink, recorded there. Saved account by account: if one fails, the page's share check
   * shows what is left to do.
   */
  async changeOwnership(ctx: ActorContext, id: string, on: string,
    owners: Array<{ username?: string; name?: string; email?: string; invite?: boolean; share: number }>): Promise<{ period: string; made: string[] }> {
    const changes = this.changes;
    if (!changes) throw new Error('ResidencyManager was started without its write side');
    const decision = await changes.decide(ctx, { action: 'accommodation-manage' });
    if (!decision.permit) throw new AccommodationRefusedError('accommodation-manage', decision);
    const { current, fresh, all, shareOf } = await this.checkOwnershipChange(ctx, id, on, owners);
    if (fresh.length > 0) {
      if (!changes.createUser || !changes.inviteUser) throw new Error('ResidencyManager was started without its account door');
      const decision = await changes.decide(ctx, { action: 'user-create' });
      if (!decision.permit) throw new AccommodationRefusedError('user-create', decision);
    }

    const period = randomUUID();
    for (const f of fresh) {
      await changes.createUser!(ctx, { username: f.username, ...(f.email ? { email: f.email } : {}), displayName: f.name });
      if (f.invite && f.email) await changes.inviteUser!(ctx, f.username);
    }
    for (const e of current) {
      await this.writeLink(ctx, e.username, { op: 'end', at: { type: 'owner', index: e.index, expected: e.expected }, on: previousDay(on) }, false);
    }
    for (const username of all) {
      await this.writeLink(ctx, username, { op: 'add', link: { parcel: id, type: 'owner', from: on, to: 'current', share: shareOf.get(username), period } }, false);
    }
    return { period, made: fresh.map(f => f.username) };
  }

  /**
   * A change of ownership checked, writing nothing: the unit, the date (after the current owners
   * began), the shares (adding up to 100), each person once, existing accounts named, and new people
   * (checkNewPerson). Read as the context given.
   */
  private async checkOwnershipChange(ctx: ActorContext, id: string, on: string,
    owners: Array<{ username?: string; name?: string; email?: string; invite?: boolean; share: number }>) {
    if (!this.accommodation(id)) throw new LinkChangeRefusedError(`no accommodation ${id}`);
    if (!isIsoDate(on)) throw new LinkChangeRefusedError(`the date the ownership changed must be a date YYYY-MM-DD, not ${on || 'empty'}`);
    if (owners.length === 0) throw new LinkChangeRefusedError('name at least one owner from that date');
    for (const o of owners) {
      if (!(typeof o.share === 'number' && o.share > 0 && o.share <= 100)) throw new LinkChangeRefusedError('each owner needs a share, a percent above 0 and at most 100');
    }
    const total = owners.reduce((t, o) => t + o.share, 0);
    if (Math.abs(total - 100) > 1e-9) throw new LinkChangeRefusedError(`the new owners' shares add up to ${total}%, not 100%`);

    const users = await this.users(ctx);
    const current = (await this.unitEntries(ctx, id)).entries.filter(e => e.type === 'owner' && e.link && e.link.to === 'current');
    const started = current.map(e => e.link!.from).sort().pop();
    if (started && on <= started) throw new LinkChangeRefusedError(`the current owners started on ${started}; a change of ownership must come after that (or is it correcting a mistake?)`);
    const fresh = owners.filter(o => !o.username).map(o => ({ share: o.share, invite: o.invite, ...checkNewPerson(users, { name: o.name ?? '', email: o.email }) }));
    const named = owners.filter(o => o.username).map(o => o.username as string);
    for (const u of named) if (!users.some(x => x.username === u)) throw new LinkChangeRefusedError(`no account named ${u}`);
    const all = [...named, ...fresh.map(f => f.username)];
    if (new Set(all).size !== all.length) throw new LinkChangeRefusedError('each owner can be named only once');
    const shareOf = new Map([...owners.filter(o => o.username).map(o => [o.username as string, o.share] as const), ...fresh.map(f => [f.username, f.share] as const)]);
    return { current, fresh, all, shareOf };
  }

  /**
   * A current owner asks for a change of owners or shares (#40; operator, 2026-10-26: the Board
   * approves). Decided with the owner's context: `accommodation-self` and a current owner of the
   * unit. The change is checked as changeOwnership checks it, under the system context, then filed
   * with core's reviews for the holders of `accommodation-ownership-review`; nothing changes until
   * one of them approves. Someone new is named by name and, if known, email; an email already on an
   * account names that account. The request's details say each owner and share in plain words, and
   * are what applyOwnershipRequest carries out.
   */
  async requestOwnershipChange(ctx: ActorContext, id: string, on: string, owners: Array<{ name?: string; email?: string; share: number; username?: string }>): Promise<{ request: string }> {
    if (!this.decide || !this.systemContext || !this.reviews) throw new Error('ResidencyManager was started without its review door');
    const decision = await this.decide(ctx, { action: 'accommodation-self' });
    if (!decision.permit) throw new AccommodationRefusedError('accommodation-self', decision);
    const me = ctx.username ?? '';
    const system = this.systemContext(`accommodation: a change of owners of unit ${id}, asked for by its owner ${me}`);
    if (!(await this.owners(system, id)).some(o => o.username === me)) throw new LinkChangeRefusedError(`you are not a current owner of unit ${id}`);
    const users = await this.users(system);
    // A current owner is named by their name, as the owner's page shows them; an email already on an
    // account names that account; anyone else is someone new. The page never shows usernames.
    const currentOwners = await this.owners(system, id);
    const named = owners.map(o => {
      if (o.username) return o;
      const same = currentOwners.filter(c => c.name.toLowerCase() === (o.name ?? '').trim().toLowerCase());
      if (same.length === 1) return { username: same[0].username, share: o.share };
      const email = (o.email ?? '').trim().toLowerCase();
      const holder = email ? users.find(u => (u.email ?? '').trim().toLowerCase() === email) : undefined;
      return holder ? { username: holder.username, share: o.share } : o;
    });
    const { all, fresh, shareOf } = await this.checkOwnershipChange(system, id, on, named);
    const label = (username: string): string => {
      const f = fresh.find(x => x.username === username);
      return f ? `${f.name} (new${f.email ? `, ${f.email}` : ''})` : memberOf(users.find(u => u.username === username) as UserRecord).name;
    };
    const details: Record<string, string | number> = { Unit: id, 'Date the ownership changes': on };
    all.forEach((username, i) => {
      const f = fresh.find(x => x.username === username);
      details[`Owner ${i + 1}`] = f ? f.name : username;
      details[`Owner ${i + 1} share`] = shareOf.get(username) as number;
      if (f) details[`Owner ${i + 1} is new`] = f.email ? `yes, ${f.email}` : 'yes';
    });
    const filed = await this.reviews.fileRequest(ctx, {
      kind: OWNERSHIP_REQUEST, handlerId: OWNERSHIP_REQUEST, decidePermission: 'accommodation-ownership-review',
      subject: `Unit ${id}`,
      summary: `From ${on}, the owners of unit ${id}: ${all.map(u => `${label(u)} ${shareOf.get(u)}%`).join(', ')}`,
      details
    });
    return { request: filed.id };
  }

  /**
   * Carries out an approved request to change the owners (#40). Core has already checked that the
   * decider holds `accommodation-ownership-review`, the only permission approving needs (operator,
   * 2026-10-26: the executive is read-only except for deciding Board reviews). So the work, new
   * accounts included, is done under the system context, with a reason naming the request and the
   * decider taken from `ctx`: the audit shows who approved and that the system carried it out.
   * Reads the unit, the date and each owner and share back from the request's details. Throws,
   * leaving the request open with the reason, when the details do not read or the change is refused.
   */
  async applyOwnershipRequest(ctx: ActorContext, request: { id?: string; details: Record<string, string | number | boolean | null> }): Promise<{ summary: string }> {
    if (!this.systemContext) throw new Error('ResidencyManager was started without its system context');
    const d = request.details;
    const id = String(d['Unit'] ?? '');
    const on = String(d['Date the ownership changes'] ?? '');
    const owners: Array<{ username?: string; name?: string; email?: string; share: number }> = [];
    for (let i = 1; d[`Owner ${i}`] !== undefined; i++) {
      const who = String(d[`Owner ${i}`]);
      const isNew = d[`Owner ${i} is new`];
      const share = Number(d[`Owner ${i} share`]);
      owners.push(isNew ? { name: who, email: String(isNew).startsWith('yes, ') ? String(isNew).slice(5) : '', share } : { username: who, share });
    }
    if (!id || owners.length === 0) throw new Error('This request does not say which unit or owners; reject it, and the owner can ask again.');
    const system = this.systemContext(`accommodation: owner-change request ${request.id ?? '(no id)'} approved by ${ctx.username ?? 'unknown'}`);
    const done = await this.changeOwnership(system, id, on, owners);
    return { summary: `The owners of unit ${id} changed from ${on}${done.made.length ? `; new account(s): ${done.made.join(', ')}` : ''}.` };
  }

  /** The ownership period an owner added on `date` joins: the one the unit's owners hold then, else a new one. */
  private async periodOn(ctx: ActorContext, id: string, date: string): Promise<string> {
    const held = (await this.linksTo(ctx, id)).filter(({ link }) => link.type === 'owner' && (holdsOn(link, date) || (link.to === 'current' && link.from > date)));
    const ids = new Set(held.map(({ link }) => link.period).filter((p): p is string => !!p));
    if (ids.size > 1) throw new LinkChangeRefusedError(`unit ${id} has more than one ownership period around ${date}; record it as a change of ownership instead`);
    return [...ids][0] ?? randomUUID();
  }

  /**
   * Gives every ownership entry with no period one, once at start-up (#43; operator, 2026-10-26:
   * each unit starts with one period, its current owners), under the system context: per unit,
   * its current owners share one new period, and entries that have ended share one per stretch of
   * the same dates. Written through UserManager's function form, one account at a time, recorded as
   * `accommodation-manage` (`owner-period-set`), naming the field, never its values.
   */
  async tagPeriods(systemCtx: ActorContext): Promise<{ tagged: number; accounts: number }> {
    const changes = this.changes;
    if (!changes) throw new Error('ResidencyManager was started without its write side');
    const users = await this.users(systemCtx);
    const untagged = users.flatMap(u => readEntries(u).entries
      .filter(e => e.type === 'owner' && e.link && !e.link.period)
      .map(e => ({ username: u.username, index: e.index, link: e.link as UnitLink })));
    if (untagged.length === 0) return { tagged: 0, accounts: 0 };
    const idFor = new Map<string, string>();
    const keyOf = (l: UnitLink): string => (l.to === 'current' ? `${l.parcel}|current` : `${l.parcel}|${l.from}|${l.to}`);
    // A unit already in periods keeps its current one: an untagged current owner joins it.
    for (const u of users) for (const l of readLinks(u).links) if (l.type === 'owner' && l.period && l.to === 'current') idFor.set(keyOf(l), l.period);
    for (const e of untagged) if (!idFor.has(keyOf(e.link))) idFor.set(keyOf(e.link), randomUUID());
    const { metadata: whoMetadata, ...who } = changes.host.actorOf(systemCtx);
    let accounts = 0;
    for (const username of [...new Set(untagged.map(e => e.username))].sort()) {
      const mine = untagged.filter(e => e.username === username);
      const ownerOf = await this.ownerMetadata(systemCtx, username);
      await changes.updateUser(username, async (current) => {
        const list = Array.isArray(current.ownership) ? [...current.ownership] : [];
        let changed = false;
        for (const e of mine) {
          const raw = list[e.index] as Record<string, unknown> | undefined;
          if (!raw || raw.period !== undefined || raw.typeOfGood !== e.link.parcel) continue;
          list[e.index] = { ...raw, period: idFor.get(keyOf(e.link)) };
          changed = true;
        }
        if (!changed) return undefined;
        await changes.recordAudit({
          eventType: changes.host.addonAuditEventName('accommodation-manage'), ...who, result: 'success',
          action: 'owner-period-set', severity: 'low', resource: [...new Set(mine.map(e => e.link.parcel))].join(','), resourceType: 'accommodation',
          metadata: { ...whoMetadata, ...ownerOf, field: 'ownership', fields: ['period'] }
        });
        return { ownership: list };
      }, systemCtx);
      accounts++;
    }
    return { tagged: untagged.length, accounts };
  }

  /** Every account, by username, as the add-on's pages offer them: display name and email. */
  async people(ctx: ActorContext): Promise<UnitMember[]> {
    return (await this.users(ctx)).map(memberOf).sort((a, b) => a.username.localeCompare(b.username));
  }

  /** Each unit's owners and occupants on a date (today unless `on` is given), from one read of the users. */
  async roster(ctx: ActorContext, ids: string[], options: { on?: string } = {}): Promise<Map<string, { owners: UnitMember[]; occupants: UnitMember[] }>> {
    const date = options.on ?? this.today();
    if (!isIsoDate(date)) throw new Error(`not a date YYYY-MM-DD: ${date}`);
    const roster = new Map(ids.map(id => [id, { owners: [] as UnitMember[], occupants: [] as UnitMember[] }]));
    const users = [...await this.users(ctx)].sort((a, b) => a.username.localeCompare(b.username));
    for (const user of users) {
      for (const link of readLinks(user).links) {
        const unit = roster.get(link.parcel);
        if (!unit || !holdsOn(link, date)) continue;
        const list = link.type === 'owner' ? unit.owners : unit.occupants;
        if (!list.some(m => m.username === user.username)) list.push(memberOf(user));
      }
    }
    return roster;
  }

  /**
   * Every entry naming the unit, read or not, oldest first, each with what the admin page needs
   * to change it (#28), and every date the unit's owners' shares do not add up to 100. An entry
   * too broken to name a unit is not here; linkProblems names it.
   */
  async unitEntries(ctx: ActorContext, id: string): Promise<{ entries: UnitEntry[]; shareProblems: string[] }> {
    const entries: UnitEntry[] = [];
    for (const user of await this.users(ctx)) {
      for (const e of readEntries(user).entries) {
        if ((e.link?.parcel ?? parcelOf(e.raw, e.type)) !== id) continue;
        entries.push({ ...memberOf(user), type: e.type, index: e.index, expected: JSON.stringify(e.raw), link: e.link, problem: e.problem });
      }
    }
    entries.sort((a, b) => (a.link?.from ?? '').localeCompare(b.link?.from ?? '') || a.username.localeCompare(b.username) || a.type.localeCompare(b.type));
    const owners = entries.flatMap(e => (e.link?.type === 'owner' ? [{ username: e.username, link: e.link }] : []));
    return { entries, shareProblems: shareProblems(owners) };
  }

  /**
   * Why an entry with these values would be refused, or null: the checks changeLink makes
   * (a known accommodation, real dates, an end not before the start), the owner's share
   * aside. For a form that takes the entry now and adds it later, after review (#32).
   */
  checkEntry(entry: { parcel: string; type: LinkType; from: string; to: string }): string | null {
    if (!this.accommodation(entry.parcel)) return `no accommodation ${entry.parcel}`;
    const stored = storedEntry(entry.type === 'owner' ? { ...entry, share: 100 } : entry);
    return 'problem' in stored ? stored.problem : null;
  }

  /**
   * Make one change to a person's links (#28), as the caller. Refused, with nothing written:
   * without `accommodation-manage` (AccommodationRefusedError, for ApiContext.enforceDeny);
   * a person or accommodation that does not exist, a malformed entry, or an entry that changed
   * since the page showed it (LinkChangeRefusedError, naming why). Recorded as
   * `accommodation-manage` before it is written, naming the fields changed, never their
   * values; a write that then fails is recorded as a failure and thrown. Then the roles job
   * is started as the caller (followRoles). A correction with a different type moves the entry
   * between `occupies` and `ownership` in the same write: an occupant who turns out to be an owner.
   *
   * Without `accommodation-manage`, a current owner of a unit may end an occupant's entry on that
   * unit (#37; settled with ngdpbase core, 2026-10-25): `accommodation-self` and
   * `accommodation-owner-self` (#60), the caller a current
   * owner of the entry's unit, an occupies entry, and `end` only; never an owner's entry. It is
   * recorded the same way, and the holders of `accommodation-notices` are told.
   */
  async changeLink(ctx: ActorContext, username: string, change: LinkChange): Promise<LinkChangeResult> {
    const changes = this.changes;
    if (!changes) throw new Error('ResidencyManager was started without its write side');
    const decision = await changes.decide(ctx, { action: 'accommodation-manage' });
    const byOwner = !decision.permit && await this.ownerMayChange(ctx, username, change);
    if (!decision.permit && !byOwner) throw new AccommodationRefusedError('accommodation-manage', decision);
    return this.writeLink(ctx, username, change, byOwner);
  }

  /**
   * changeLink once the caller is allowed: checks the entry, records it first, and writes it. Also
   * what changeOwnership uses after its own decision, so a Board member approving a request needs
   * the review permission, not `accommodation-manage`.
   */
  private async writeLink(ctx: ActorContext, username: string, change: LinkChange, byOwner: boolean): Promise<LinkChangeResult> {
    const changes = this.changes;
    if (!changes) throw new Error('ResidencyManager was started without its write side');
    if (!(await this.users(ctx)).some(u => u.username === username)) throw new LinkChangeRefusedError(`no account named ${username}`);
    // An owner added as a correction joins the unit's ownership period on its start date (#43);
    // a correction of an entry keeps the period the entry has.
    if ((change.op === 'add' || (change.op === 'correct' && change.at.type === 'occupant')) && change.link.type === 'owner' && !change.link.period) {
      change = { ...change, link: { ...change.link, period: await this.periodOn(ctx, change.link.parcel, change.link.from) } };
    }
    const type = change.op === 'add' || change.op === 'correct' ? change.link.type : change.at.type;
    const field = fieldOf(type);
    // A correction that changes the type moves the entry to the other list, in the same write.
    const fromField = change.op === 'correct' && change.at.type !== change.link.type ? fieldOf(change.at.type) : field;
    const ownerOf = await this.ownerMetadata(ctx, username);
    const { metadata: whoMetadata, ...who } = changes.host.actorOf(ctx);
    let planned: { next: unknown[]; parcel: string; fields: string[]; left?: unknown[] } | null = null;
    const record = (result: 'success' | 'failure', reason?: string): AccommodationAuditRecord => ({
      eventType: changes.host.addonAuditEventName('accommodation-manage'),
      ...who,
      result,
      action: `${type}-${change.op}`, severity: 'medium', resource: planned?.parcel ?? '', resourceType: 'accommodation',
      metadata: { ...whoMetadata, ...ownerOf, field, ...(fromField !== field ? { movedFrom: fromField } : {}), fields: planned?.fields ?? [], ...(reason ? { reason } : {}) }
    });

    // One step from read to write (ngdpbase#2025, 5.28.0): the list is read from the account as it
    // is now, inside its own key, so a change made at the same moment is never lost. A refusal or a
    // record that cannot be written throws inside, and nothing is written.
    let recorded = false;
    try {
      await changes.updateUser(username, async (current) => {
        const listOf = (f: 'ownership' | 'occupies'): unknown[] => {
          const value = current[f];
          if (value !== undefined && !Array.isArray(value)) throw new LinkChangeRefusedError(`${username}: ${f} is not a list; it has to be fixed on the account first`);
          return [...(value ?? [])];
        };
        if (fromField === field) {
          planned = this.plan(username, field, listOf(field), change);
        } else if (change.op === 'correct') {
          const left = this.plan(username, fromField, listOf(fromField), { op: 'remove', at: change.at });
          const added = this.plan(username, field, listOf(field), { op: 'add', link: change.link });
          planned = left && added ? { ...added, left: left.next } : null;
        }
        if (!planned) return undefined;
        // on-failure refuse: no record, no change.
        await changes.recordAudit(record('success'));
        recorded = true;
        return { [field]: planned.next, ...(planned.left ? { [fromField]: planned.left } : {}) };
      }, ctx);
    } catch (err) {
      if (recorded) await changes.recordAudit(record('failure', err instanceof Error ? err.message : String(err))).catch(() => undefined);
      throw err;
    }
    const done = planned as { next: unknown[] } | null;
    if (!done) return { changed: false };

    await changes.followRoles?.(ctx);
    if (byOwner && change.op === 'end') {
      await changes.notify?.('Occupant ended by an owner', `An owner of unit ${(planned as { parcel: string } | null)?.parcel ?? ''} ended an occupant's entry.`);
    }
    if (change.op !== 'add') return { changed: true };
    const index = done.next.length - 1;
    return { changed: true, at: { type, index, expected: JSON.stringify(done.next[index]) } };
  }

  /**
   * Whether the caller may make this change as an owner of the unit (#37): `accommodation-self` and
   * `accommodation-owner-self` (#60), a
   * current ownership entry on the unit, and either adding an occupies entry on that unit or ending
   * one. For an end, the entry is read here to find its unit; the write then checks it has not
   * changed since. Never an owner's entry: those need approval (#40).
   */
  private async ownerMayChange(ctx: ActorContext, username: string, change: LinkChange): Promise<boolean> {
    if (!this.decide || !this.systemContext || !ctx.username) return false;
    const adding = change.op === 'add' && change.link.type === 'occupant';
    const ending = change.op === 'end' && change.at.type === 'occupant';
    if (!adding && !ending) return false;
    for (const action of ['accommodation-self', 'accommodation-owner-self']) {
      if (!(await this.decide(ctx, { action })).permit) return false;
    }
    const system = this.systemContext(`accommodation: whether ${ctx.username} owns the unit of ${username}'s occupancy`);
    if (change.op === 'add') return (await this.owners(system, change.link.parcel)).some(o => o.username === ctx.username);
    const target = (await this.users(system)).find(u => u.username === username);
    const entry = target ? readEntries(target).entries.find(e => e.type === 'occupant' && e.index === change.at.index) : undefined;
    if (!entry?.link || JSON.stringify(entry.raw) !== change.at.expected) return false;
    return (await this.owners(system, entry.link.parcel)).some(o => o.username === ctx.username);
  }

  /**
   * The list after the change, the unit it is about and the names of the fields it changes;
   * null when a correction changes nothing. Throws LinkChangeRefusedError with the reason.
   */
  private plan(username: string, field: string, list: unknown[], change: LinkChange): { next: unknown[]; parcel: string; fields: string[] } | null {
    const known = (parcel: string): void => {
      if (!this.accommodation(parcel)) throw new LinkChangeRefusedError(`no accommodation ${parcel}`);
    };
    const stored = (link: UnitLink): Record<string, unknown> => {
      const s = storedEntry(link);
      if ('problem' in s) throw new LinkChangeRefusedError(s.problem);
      return s.entry;
    };
    if (change.op === 'add') {
      known(change.link.parcel);
      const entry = stored(change.link);
      return { next: [...list, entry], parcel: change.link.parcel, fields: Object.keys(entry).sort() };
    }

    const { index, expected } = change.at;
    if (!Number.isInteger(index) || index < 0 || index >= list.length || JSON.stringify(list[index]) !== expected) {
      throw new LinkChangeRefusedError(`${username}: ${field}[${index}] has changed since the page was shown; reload it and try again`);
    }
    const raw = list[index];
    const was = readEntries({ username, [field]: [raw] }).entries[0];
    const parcel = was?.link?.parcel ?? parcelOf(raw, change.at.type) ?? '';

    if (change.op === 'remove') {
      return { next: list.filter((_, i) => i !== index), parcel, fields: [] };
    }
    if (change.op === 'end') {
      if (!was?.link) throw new LinkChangeRefusedError(`${username}: ${field}[${index}] cannot be read (${was?.problem ?? 'unknown'}); correct it instead`);
      if (was.link.to !== 'current') throw new LinkChangeRefusedError(`${username}: ${field}[${index}] already ended on ${was.link.to}; correct it instead`);
      const entry = stored({ ...was.link, to: change.on });
      return { next: list.map((e, i) => (i === index ? { ...(raw as object), ...entry } : e)), parcel, fields: changedKeys(raw, entry) };
    }
    known(change.link.parcel);
    const entry = stored(change.link);
    const fields = changedKeys(raw, entry);
    if (fields.length === 0) return null;
    return { next: list.map((e, i) => (i === index ? { ...(raw as object), ...entry } : e)), parcel: change.link.parcel, fields };
  }

  /**
   * Every malformed link on any user record, each naming the user and the entry, then every
   * date a unit's owners' shares do not add up to 100; never guessed at.
   */
  async linkProblems(ctx: ActorContext): Promise<string[]> {
    const read = (await this.users(ctx)).map(u => ({ username: u.username, ...readLinks(u) }));
    return [
      ...read.flatMap(r => r.problems),
      ...shareProblems(read.flatMap(r => r.links.map(link => ({ username: r.username, link })))),
      ...periodProblems(read.flatMap(r => r.links.map(link => ({ username: r.username, link }))))
    ];
  }
}
