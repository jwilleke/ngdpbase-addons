/**
 * NoticeManager — the notices the board posts for residents or owners (#62, slice 6 of
 * ngdpbase#2391). Registered on the engine as 'NoticeManager'.
 *
 * `post` asks association-notice-post again (the forms route asked it before the handler ran),
 * checks the answers, records `notice-post` before it keeps anything (on-failure refuse), and
 * keeps the notice in the add-on's database. The poster is kept as an identity @id for the audit
 * record's sake and is never read back: `current`, the read the Home list uses, has no field for it.
 * Headline and text are kept as typed, plain text, and escaped by `current`, so a page that prints
 * them cannot print markup.
 */
import type { ActorContext, AddonHost, Decision } from '@jwilleke/ngdpbase-types';

export type NoticeAudience = 'residents' | 'owners';

/** The slice of the SQLite handle this manager uses. */
export interface NoticeDb {
  prepare(sql: string): { run(...params: unknown[]): unknown; get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
}

/** A submission as the forms add-on hands it to the handler. */
export interface NoticeSubmission {
  id: string;
  /** The poster's identity @id (core's forms add-on). */
  submittedBy: string;
  data: Record<string, unknown>;
}

/** What the handler answers the forms add-on: accepted, or refused with a message per field. */
export type NoticeResult = { ok: true } | { ok: false; error: string; fields?: Record<string, string> };

/** What the manager hands to the audit door; index.ts wraps ngdpbase's recordAuditEvent. */
export interface NoticeAuditRecord {
  eventType: ReturnType<AddonHost['addonAuditEventName']>;
  user: string;
  actor?: string;
  ipAddress: string | undefined;
  result: 'success';
  action: string;
  severity: 'low';
  resource: string;
  resourceType: 'notice';
  metadata: Record<string, unknown>;
}

/** A current notice as a page shows it: headline and text already escaped, no poster. */
export interface CurrentNotice {
  id: string;
  headline: string;
  text: string;
  showFrom: string;
  showUntil: string;
  postedOn: string;
}

export interface NoticeManagerOptions {
  db: NoticeDb;
  /** ngdpbase's decision point, with the caller's context as given. */
  decide: (ctx: ActorContext, request: { action: string }) => Promise<Decision>;
  /** ngdpbase's recordAuditEvent for this add-on; throws when a refuse event cannot be written. */
  recordAudit: (record: NoticeAuditRecord) => Promise<void>;
  host?: Pick<AddonHost, 'actorOf' | 'addonAuditEventName'>;
  /** Tells the page cache the notices changed, so a page that lists them is rendered again (#64). */
  bump?: () => Promise<unknown>;
  now?: () => Date;
}

export const NOTICE_POST = 'association-notice-post';
const HEADLINE_MAX = 200;
const TEXT_MAX = 5000;
const AUDIENCES: Record<string, NoticeAudience> = { Residents: 'residents', 'Owners only': 'owners' };

/** A real calendar date, YYYY-MM-DD. */
function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, c => ESCAPES[c] as string);

/** A form answer as a string, as typed: line breaks in the text matter, so only the ends are trimmed. */
function answer(data: Record<string, unknown>, name: string): string {
  const value = data[name];
  return typeof value === 'string' ? value.trim() : '';
}

export default class NoticeManager {
  private readonly options: NoticeManagerOptions;
  private readonly now: () => Date;

  constructor(options: NoticeManagerOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Keep one notice, posted by `ctx`. Refused, with nothing kept or recorded: a caller without
   * association-notice-post (signed out included), an empty or over-long headline or text, an
   * audience that is not residents or owners, a date that is not a date, or a show-until before
   * the show-from. A record that cannot be written throws and nothing is kept.
   */
  async post(ctx: ActorContext, submission: NoticeSubmission): Promise<NoticeResult> {
    const decision = await this.options.decide(ctx, { action: NOTICE_POST });
    if (!decision.permit) return { ok: false, error: 'You may not post notices' };

    const { data } = submission;
    const headline = answer(data, 'headline');
    const text = answer(data, 'text');
    const audience = AUDIENCES[answer(data, 'audience')];
    const showFrom = answer(data, 'showFrom');
    const showUntil = answer(data, 'showUntil');
    const fields: Record<string, string> = {};
    if (!headline) fields['headline'] = 'A headline is required';
    else if (headline.length > HEADLINE_MAX) fields['headline'] = `At most ${HEADLINE_MAX} characters`;
    if (!text) fields['text'] = 'The notice is required';
    else if (text.length > TEXT_MAX) fields['text'] = `At most ${TEXT_MAX} characters`;
    if (!audience) fields['audience'] = 'Choose Residents or Owners only';
    if (!isDate(showFrom)) fields['showFrom'] = 'A date is required';
    if (!isDate(showUntil)) fields['showUntil'] = 'A date is required';
    else if (isDate(showFrom) && showUntil < showFrom) fields['showUntil'] = 'Show until cannot be before show from';
    if (Object.keys(fields).length > 0 || !audience) return { ok: false, error: 'Please correct the marked fields', fields };

    const { host } = this.options;
    if (!host) throw new Error('NoticeManager was started without a host');
    const { metadata: whoMetadata, ...who } = host.actorOf(ctx);
    // on-failure refuse: no record, nothing kept. Names the notice and its audience, never its words.
    await this.options.recordAudit({
      eventType: host.addonAuditEventName('notice-post'),
      ...who,
      result: 'success', action: 'notice-post', severity: 'low', resource: submission.id, resourceType: 'notice',
      metadata: { ...whoMetadata, noticeId: submission.id, audience, showFrom, showUntil }
    });
    this.options.db.prepare(`INSERT INTO association_notices
      (id, headline, body, audience, show_from, show_until, posted_on, posted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(submission.id, headline, text, audience, showFrom, showUntil, this.now().toISOString().slice(0, 10), submission.submittedBy);
    await this.options.bump?.();
    return { ok: true };
  }

  /**
   * The notices current on `today` (default: today, UTC; a page on a site in another zone passes its
   * own day) for `audience`, newest first, both ends of the dates included. Headline and text are
   * escaped; there is no poster. An audience that is not residents or owners gets nothing.
   * Who may see the list is the page's to decide; this answers for the audience it is asked for.
   */
  async current(audience: NoticeAudience, today?: string): Promise<CurrentNotice[]> {
    if (audience !== 'residents' && audience !== 'owners') return [];
    const day = today ?? this.now().toISOString().slice(0, 10);
    const rows = this.options.db.prepare(`SELECT id, headline, body, show_from, show_until, posted_on FROM association_notices
      WHERE audience = ? AND show_from <= ? AND show_until >= ? ORDER BY posted_on DESC, show_from DESC, id`).all(audience, day, day) as
      Array<{ id: string; headline: string; body: string; show_from: string; show_until: string; posted_on: string }>;
    return rows.map(r => ({
      id: r.id, headline: escapeHtml(r.headline), text: escapeHtml(r.body),
      showFrom: r.show_from, showUntil: r.show_until, postedOn: r.posted_on
    }));
  }
}
