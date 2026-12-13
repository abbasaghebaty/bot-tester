import { POWER_SECTION_KEYS } from '../catalog/powers/sections.js';

export function validatePowers(powers, {
  characters = [],
  techniqueIds = new Set(),
  defenseIds = new Set(),
} = {}) {
  const errors = [];
  if (!Array.isArray(powers)) return ['powers must be an array'];

  const characterById = new Map(characters.map((character) => [character.id, character]));
  const powerIds = new Set();
  const poweredCharacters = new Set();

  powers.forEach((power, index) => {
    const at = `powers[${index}]`;
    if (!power?.id) errors.push(`${at}: id is required`);
    else if (powerIds.has(power.id)) errors.push(`${at}: duplicate id ${power.id}`);
    else powerIds.add(power.id);

    const character = characterById.get(power?.characterId);
    if (!character) {
      errors.push(`${at}: unknown characterId ${String(power?.characterId)}`);
      return;
    }
    if (poweredCharacters.has(character.id)) {
      errors.push(`${at}: duplicate power for character ${character.id}`);
    }
    poweredCharacters.add(character.id);

    if (!power.sections || typeof power.sections !== 'object' || Array.isArray(power.sections)) {
      errors.push(`${at}: sections must be an object`);
      return;
    }

    const present = Object.keys(power.sections);
    for (const key of POWER_SECTION_KEYS) {
      if (!present.includes(key)) errors.push(`${at}: missing section ${key}`);
    }
    for (const key of present) {
      if (!POWER_SECTION_KEYS.includes(key)) errors.push(`${at}: unknown section ${key}`);
    }

    const allowedTechniques = new Set(character.techniqueIds || []);
    const assignedTechniques = new Set();
    const assignedItems = new Set();

    for (const key of POWER_SECTION_KEYS) {
      const items = power.sections[key];
      if (!Array.isArray(items)) {
        errors.push(`${at}.sections.${key}: must be an array`);
        continue;
      }
      for (const itemId of items) {
        if (typeof itemId !== 'string' || !itemId) {
          errors.push(`${at}.sections.${key}: item ids must be non-empty strings`);
          continue;
        }
        if (assignedItems.has(itemId)) {
          errors.push(`${at}.sections.${key}: duplicate item ${itemId}`);
        }
        assignedItems.add(itemId);

        if (itemId.startsWith('tech_')) {
          if (!techniqueIds.has(itemId)) errors.push(`${at}.sections.${key}: unknown technique ${itemId}`);
          else if (!allowedTechniques.has(itemId)) {
            errors.push(`${at}.sections.${key}: technique ${itemId} is not owned by ${character.id}`);
          } else {
            assignedTechniques.add(itemId);
          }
        } else if (itemId.startsWith('def_')) {
          if (!defenseIds.has(itemId)) errors.push(`${at}.sections.${key}: unknown defense ${itemId}`);
        } else {
          errors.push(`${at}.sections.${key}: item ${itemId} has an unsupported reference type`);
        }
      }
    }

    for (const techniqueId of character.techniqueIds || []) {
      if (!assignedTechniques.has(techniqueId)) {
        errors.push(`${at}: technique ${techniqueId} is not included in any Power section`);
      }
    }
  });

  for (const character of characters) {
    if (!poweredCharacters.has(character.id)) {
      errors.push(`powers: character ${character.id} has no Power catalog entry`);
    }
  }

  return errors;
}
