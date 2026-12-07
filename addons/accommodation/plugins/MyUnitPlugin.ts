/**
 * [{MyUnit}] — the viewer's own current units, for Home (#67, slice 19 of ngdpbase#2391).
 *
 * Units come from ResidencyManager.ownUnits with the viewer's context, which decides again and returns
 * only the viewer's own entries. Only the unit's address and how the viewer holds it are shown, never
 * another person. Nothing at all (an empty string) for a signed-out viewer, for a viewer the door
 * refuses, and for an account with no current ownership or occupancy entry, Admin included.
 *
 * What it says and where its link goes are MY_UNIT_TEMPLATE and MY_ACCOMMODATION_URL below; where it sits
 * on Home is the site's page, which calls the plugin after the discussion list.
 *
 * The page cache keys a render by viewer and roles; the stores and the date (the 'Clock' topic, so an
 * entry that starts or ends drops in or out) are declared so the page is re-rendered when they change.
 */
import type { PluginFormatters } from '@jwilleke/ngdpbase-types';
import type ResidencyManager from '../managers/ResidencyManager.js';
import type { OwnUnit } from '../managers/ResidencyManager.js';
import { unitAddress } from '../managers/billing.js';
import type AccommodationManager from '../managers/AccommodationManager.js';

interface PluginContext {
  formatters: Pick<PluginFormatters, 'escapeHtml'>;
  userContext?: { username?: string; isAuthenticated?: boolean; authenticated?: boolean };
  dependsOn?: (topic: string) => void;
  engine?: { getManager(name: string): unknown };
}

export const MY_ACCOMMODATION_URL = '/addons/accommodation/mine';

const HELD_AS = { owner: 'You own this unit', occupant: 'You live in this unit', both: 'You own and live in this unit' };

/**
 * The panel: {units} is one line per unit, already escaped; {link} the URL to My accommodation.
 * fw-home-unit and fw-home-title are the Home panel's classes (the fairways theme's home.css), so the
 * box exists only when there is a unit to put in it.
 */
export const MY_UNIT_TEMPLATE = `<div class="fw-home-unit">
<div class="my-unit">
  <h2 class="fw-home-title">My unit</h2>
  <ul class="list-unstyled">
{units}
  </ul>
  <a href="{link}">My accommodation</a>
</div>
</div>`;

const heldAs = (as: OwnUnit['as']): string => as.length > 1 ? HELD_AS.both : as[0] === 'owner' ? HELD_AS.owner : HELD_AS.occupant;

const MyUnitPlugin = {
  name: 'MyUnit',
  description: "The signed-in viewer's own current units, with a link to My accommodation",
  author: 'jwilleke',
  version: '0.1.0',

  async execute(context: PluginContext): Promise<string> {
    const viewer = context.userContext;
    const signedIn = (viewer?.isAuthenticated === true || viewer?.authenticated === true) && !!viewer.username && viewer.username !== 'anonymous';
    if (!signedIn) return '';
    context.dependsOn?.('AccommodationManager');
    context.dependsOn?.('ResidencyManager');
    context.dependsOn?.('Clock');
    const residency = context.engine?.getManager('ResidencyManager') as ResidencyManager | null | undefined;
    const accommodations = context.engine?.getManager('AccommodationManager') as AccommodationManager | null | undefined;
    if (!residency) return '';
    let units: OwnUnit[];
    try {
      units = await residency.ownUnits(viewer as never);
    } catch {
      // Refused (no accommodation-self, as for an Admin with no unit) or unreadable: no panel.
      return '';
    }
    if (units.length === 0) return '';
    const { escapeHtml } = context.formatters;
    const lines = units.map(u => {
      const address = accommodations ? unitAddress(accommodations.get(u.id))?.streetAddress ?? u.id : u.id;
      return `    <li><strong>${escapeHtml(address)}</strong> <small class="text-muted">${escapeHtml(heldAs(u.as))}</small></li>`;
    });
    return MY_UNIT_TEMPLATE.replace('{units}', () => lines.join('\n')).replace('{link}', () => MY_ACCOMMODATION_URL);
  }
};

export default MyUnitPlugin;
