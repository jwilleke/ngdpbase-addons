/**
 * [{AssociationNotices max='3'}] — the newest current residents notices (#64, slice 8 of
 * ngdpbase#2391), for Home and the Board Notices page.
 *
 * Signed out: nothing, not even the heading. Signed in: the notices, headline and text escaped by
 * NoticeManager, each with its posted date and no poster. The "Post a notice" button shows only to a
 * holder of association-notice-post, asked of the decision point as the viewer. Only the residents
 * audience is read here: owners-only notices never reach this list.
 *
 * The page cache keys a render by viewer and roles; the notice store (a topic NoticeManager bumps
 * when a notice is posted) and the date (the 'Clock' topic, so an expiring notice drops out) are
 * declared so the page is re-rendered when either changes.
 */
import type { PluginFormatters } from '@jwilleke/ngdpbase-types';
import type NoticeManager from '../managers/NoticeManager.js';
import { NOTICE_POST } from '../managers/NoticeManager.js';

interface PluginContext {
  formatters: Pick<PluginFormatters, 'escapeHtml'>;
  userContext?: { username?: string; isAuthenticated?: boolean; authenticated?: boolean };
  dependsOn?: (topic: string) => void;
  engine?: { getManager(name: string): unknown };
}

interface DecisionPointLike { permits(subject: unknown, action: string): Promise<boolean> }

export const NOTICE_TOPIC = 'NoticeManager';
const CLOCK_TOPIC = 'Clock';
const BOARD_NOTICES_URL = '/view/Board%20Notices';
const POST_NOTICE_URL = '/view/Post%20a%20Notice';
const DEFAULT_MAX = 3;
const MAX_LIMIT = 50;

function limit(value: unknown): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_LIMIT) : DEFAULT_MAX;
}

const AssociationNoticesPlugin = {
  name: 'AssociationNotices',
  description: "The newest current residents notices, with See all and, for a poster, Post a notice",
  author: 'jwilleke',
  version: '0.1.0',

  async execute(context: PluginContext, params: Record<string, string | number | boolean | undefined>): Promise<string> {
    const viewer = context.userContext;
    const signedIn = (viewer?.isAuthenticated === true || viewer?.authenticated === true) && !!viewer.username && viewer.username !== 'anonymous';
    if (!signedIn) return '';
    context.dependsOn?.(NOTICE_TOPIC);
    context.dependsOn?.(CLOCK_TOPIC);
    const notices = context.engine?.getManager(NOTICE_TOPIC) as NoticeManager | null | undefined;
    if (!notices) return '';
    const pdp = context.engine?.getManager('PolicyDecisionPoint') as DecisionPointLike | null | undefined;
    // No decision point is a "no".
    const mayPost = pdp ? await pdp.permits(viewer, NOTICE_POST) : false;

    const { escapeHtml } = context.formatters;
    const shown = (await notices.current('residents')).slice(0, limit(params['max']));
    let html = '<div class="association-notices">\n';
    if (shown.length === 0) {
      html += '  <p class="text-muted">No notices right now.</p>\n';
    } else {
      html += '  <ul class="list-unstyled">\n';
      for (const n of shown) {
        html += `    <li class="mb-3"><strong>${n.headline}</strong> <small class="text-muted">${escapeHtml(n.postedOn)}</small>\n`
          + `      <div style="white-space:pre-line">${n.text}</div></li>\n`;
      }
      html += '  </ul>\n';
    }
    html += `  <a href="${BOARD_NOTICES_URL}">See all</a>\n`;
    if (mayPost) html += `  <a class="btn btn-primary btn-sm ms-3" href="${POST_NOTICE_URL}">Post a notice</a>\n`;
    return `${html}</div>`;
  }
};

export default AssociationNoticesPlugin;
