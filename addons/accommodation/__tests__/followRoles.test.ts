/**
 * followRolesJob: the roles job started right after a change to the dated entries (#23).
 *
 * It is handed the actor of the change (a PermissionSubject from ctx.getActor(), or a system
 * context), never the request's ApiContext, so it cannot ask the host for a request-bound job
 * context: from ngdpbase#2259 the host refuses jobContextFromRequest anything but an ApiContext.
 * It runs as the system, as the daily run does, and the reason names who changed what
 * (ngdpbase-addons#76: as the owner it was refused identity-read).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import type { ActorContext } from '@jwilleke/ngdpbase-types';
import { buildAddonHost } from '@jwilleke/ngdpbase-types/testing';
import { followRolesJob } from '../managers/followRoles.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;

/** The host as ngdpbase#2259 builds it: jobContextFromRequest takes only an ApiContext. */
function hostAfter2259() {
  const host = buildAddonHost('accommodation', defaults);
  const errors: string[] = [];
  return {
    errors,
    host: {
      ...host,
      jobContextFromRequest: (ctx: unknown) => {
        if (!(ctx instanceof host.ApiContext)) throw new Error("Add-on 'accommodation' passed something that is not a request to jobContextFromRequest.");
        return host.jobContextFromRequest(ctx);
      },
      logger: { ...host.logger, error: (message: string) => { errors.push(message); } }
    } as unknown as typeof host
  };
}

const owner = { username: 'owner.joe', roles: [], isAuthenticated: true } as unknown as ActorContext;
const admin = { username: 'admin', roles: ['admin'], isAuthenticated: true } as unknown as ActorContext;

describe('followRolesJob', () => {
  test.each([['an owner', owner], ['an admin', admin]])('starts the roles job as the system when %s made the change', async (_who, actor) => {
    const { host, errors } = hostAfter2259();
    const enqueued: Array<{ id: string; by: Record<string, unknown> }> = [];
    await followRolesJob(host, { enqueue: async (id, by) => { enqueued.push({ id, by: by as unknown as Record<string, unknown> }); return 'run-1'; } })(actor);

    expect(errors).toEqual([]);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.id).toBe('accommodation.roles');
    expect(enqueued[0]!.by).toMatchObject({ origin: 'boot', username: host.systemContext('x').username });
    expect(enqueued[0]!.by['username']).not.toBe((actor as unknown as { username: string }).username === 'admin' ? 'nobody' : 'owner.joe');
    expect(String(enqueued[0]!.by['reason'])).toContain((actor as unknown as { username: string }).username);
  });

  test('a job that cannot be enqueued is logged, not thrown: the daily run follows', async () => {
    const { host, errors } = hostAfter2259();
    await followRolesJob(host, { enqueue: async () => { throw new Error('queue is down'); } })(owner);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('The roles job could not be started after a change by owner.joe: queue is down');
  });
});
