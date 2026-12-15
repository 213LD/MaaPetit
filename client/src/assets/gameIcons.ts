import navWheat from './icons/nav-wheat.webp';
import navFlower from './icons/nav-flower.webp';
import navDish from './icons/nav-dish.webp';
import navStarsea from './icons/nav-starsea.webp';
import navPlan from './icons/nav-plan.webp';
import navCards from './icons/nav-cards.webp';
import navGift from './icons/nav-gift.webp';
import navStats from './icons/nav-stats.webp';
import navTicket from './icons/nav-ticket.webp';
import navNpc from './icons/nav-npc.webp';
import navShell from './icons/nav-shell.webp';
import footprintIcon from './icons/footprint.png';
import fishIcon from './icons/fish-2.webp';
import homeWorld from './icons/home-world.webp';
import appliancePot from './icons/appliance-pot.webp';
import applianceOven from './icons/appliance-oven.webp';
import applianceJuicer from './icons/appliance-juicer.webp';

/** Bundled offline game sprites matching the Artideck Chapter 8 iconography. */
export const GAME_ICONS = {
  footprint: footprintIcon,
  wheat: navWheat,
  flower: navFlower,
  dish: navDish,
  npc: navNpc,
  shell: navShell,
  starsea: navStarsea,
  plan: navPlan,
  cards: navCards,
  gift: navGift,
  trophy: navStats,
  ticket: navTicket,
  fish: fishIcon,
  homeWorld,
  appliancePot,
  applianceOven,
  applianceJuicer,
} as const;
