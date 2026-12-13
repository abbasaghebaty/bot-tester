// Runtime compatibility adapter for the player-visible Power catalog.
import { listPublicPowers } from './registry/powers.js';

export const POWERS = Object.fromEntries(
  listPublicPowers({ includeHidden: true }).map((power) => [power.character.key, power])
);
