import { POWER_CATALOG } from '../catalog/powers/index.js';
import { POWER_SECTIONS } from '../catalog/powers/sections.js';
import { CHARACTER_CATALOG } from '../catalog/characters/index.js';
import { TECHNIQUE_CATALOG } from '../catalog/techniques/index.js';
import { DEFENSE_CATALOG } from '../catalog/defenses/index.js';

const characterById = new Map(CHARACTER_CATALOG.map((item) => [item.id, item]));
const characterByKey = new Map(CHARACTER_CATALOG.map((item) => [item.key, item]));
const techniqueById = new Map(TECHNIQUE_CATALOG.map((item) => [item.id, item]));
const defenseById = new Map(DEFENSE_CATALOG.map((item) => [item.id, item]));
const powerByCharacterId = new Map(POWER_CATALOG.map((item) => [item.characterId, item]));

// Player-visible projection: identity and names only. Rank, base damage,
// per-die values and other internal calculations stay in the confidential
// Ruleset and are never copied into this object.
function publicEntry(record) {
  if (!record) return null;
  return {
    id: record.id,
    code: record.code,
    key: record.key,
    name: { fa: record.name?.fa || record.key || record.id },
  };
}

export function getPowerRecordByCharacterId(characterId) {
  return powerByCharacterId.get(String(characterId || '')) || null;
}

export function getPowerRecordByCharacterKey(characterKey) {
  const character = characterByKey.get(String(characterKey || '').trim().toLowerCase());
  return character ? getPowerRecordByCharacterId(character.id) : null;
}

export function getPowerCharacterInfo(characterKey) {
  const character = characterByKey.get(String(characterKey || '').trim().toLowerCase());
  if (!character) return null;
  return {
    key: character.key,
    code: character.code,
    name: { fa: character.name.fa },
    hp: character.stats.hp,
    np: character.stats.np,
  };
}

export function getPublicPowerByCharacterKey(characterKey, { includeHidden = false } = {}) {
  const character = characterByKey.get(String(characterKey || '').trim().toLowerCase());
  if (!character || (!includeHidden && (!character.active || character.hidden))) return null;
  const record = getPowerRecordByCharacterId(character.id);
  if (!record) return null;

  const sections = POWER_SECTIONS.map((section) => {
    const entries = (record.sections[section.id] || []).map((id) =>
      publicEntry(techniqueById.get(id) || defenseById.get(id))
    ).filter(Boolean);
    return {
      id: section.id,
      title: section.fa,
      entries,
    };
  });

  return {
    character: {
      key: character.key,
      code: character.code,
      name: { fa: character.name.fa },
      hp: character.stats.hp,
      np: character.stats.np,
    },
    sections,
  };
}

export function listPublicPowers({ includeHidden = false } = {}) {
  return CHARACTER_CATALOG
    .filter((character) => character.active && (includeHidden || !character.hidden))
    .map((character) => getPublicPowerByCharacterKey(character.key, { includeHidden }))
    .filter(Boolean);
}

// Internal rules/catalog use only. Callers in the player-facing surface must
// use the public projection above.
export function getStoreRecordByCharacterKey(characterKey) {
  return getPowerRecordByCharacterKey(characterKey);
}

export function getPowerSectionDefinition(sectionId) {
  return POWER_SECTIONS.find((section) => section.id === sectionId) || null;
}

export function getPowerSectionDefinitions() {
  return POWER_SECTIONS;
}
