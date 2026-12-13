// Pure NP-cost helpers shared by attacks, defenses and buffs.
// No D1/Telegram access.

// Round a non-negative value down to the nearest multiple of five.
export function roundDownToFive(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.floor(amount / 5) * 5;
}

// Standard NP cost: half of the calculated value, rounded down to a multiple
// of five. Type-specific extras are applied after this rounding.
export function standardNpCost(value) {
  return roundDownToFive((Number(value) || 0) / 2);
}
