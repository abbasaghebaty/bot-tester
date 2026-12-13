// Shared positive-dice scaling for attacks, defenses and buffs.
// The base value is the full value at positive dice result 1; every additional
// point adds STEP. No D1/Telegram access.
import { STEP } from './constants.js';

export function scaledValue(baseValue, positiveDice) {
  const base = Number(baseValue);
  const dice = Math.floor(Number(positiveDice));
  if (!Number.isFinite(base) || !Number.isFinite(dice) || dice <= 0) return 0;
  return Math.max(0, base + STEP * (dice - 1));
}
