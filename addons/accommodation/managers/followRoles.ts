/**
 * The roles job started right after a change to the dated entries (#23), so the `owner` and
 * `occupant` roles follow now rather than at the daily run. Kept apart from register() so a
 * test can drive it with a stand-in host and job manager.
 */
import type { ActorContext, AddonHost } from '@jwilleke/ngdpbase-types';

export interface RolesJobDoor {
  enqueue(jobId: string, requestedBy: ReturnType<AddonHost['systemContext']>): Promise<string>;
}

/**
 * The job runs as the system, as its daily run does. The caller holds an actor, not the request's
 * `ApiContext`, and since ngdpbase#2259 the host builds a request-bound job context only from an
 * `ApiContext`. It also keeps an owner's change from running the job as the owner, who is refused
 * `identity-read` (#76). The reason names who made the change, for the record.
 *
 * A job that cannot even start is logged and never thrown: the change already succeeded and the
 * daily run follows.
 */
export function followRolesJob(host: AddonHost, jobs: RolesJobDoor): (ctx: ActorContext) => Promise<void> {
  return async (ctx) => {
    try {
      await jobs.enqueue('accommodation.roles', host.systemContext(`accommodation: roles follow a change by ${ctx.username}`));
    } catch (err) {
      host.logger.error(`[accommodation] The roles job could not be started after a change by ${ctx.username}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}
