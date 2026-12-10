/**
 * The roles job started right after a change to the dated entries (#23), so the `owner` and
 * `occupant` roles follow now rather than at the daily run. Kept apart from register() so a
 * test can drive it with a stand-in host and job manager.
 */
import type { ActorContext, AddonHost } from '@jwilleke/ngdpbase-types';

export interface RolesJobDoor {
  enqueue(jobId: string, requestedBy: ReturnType<AddonHost['jobContextFromRequest']>): Promise<string>;
}

/**
 * A job that cannot even start is logged and never thrown: the change already succeeded and the
 * daily run follows.
 */
export function followRolesJob(host: AddonHost, jobs: RolesJobDoor): (ctx: ActorContext) => Promise<void> {
  return async (ctx) => {
    try {
      await jobs.enqueue('accommodation.roles', host.jobContextFromRequest(ctx as never));
    } catch (err) {
      host.logger.error(`[accommodation] The roles job could not be started after a change by ${ctx.username}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}
