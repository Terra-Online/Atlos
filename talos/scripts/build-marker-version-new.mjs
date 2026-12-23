import baseline from './marker-version-baselines/1.6.snapshot.json' with { type: 'json' };

export const currentVersion = '1.7';
const previousIds = new Set(baseline.markers.map(([id]) => String(id)));
export const previousVersion = [baseline.version, previousIds.size];
const rules = {
  include: [
    'collection.*',
    'exploration.*',
    'archives.*',
    'natural.originium_spot',
    'natural.cuprium_spot',
    'natural.ferrium_spot',
    'natural.amethyst_spot',
    'natural.inergen_spot',
    'natural.xiragen_spot',
  ],
};

const normalizeRuleToken = (value) =>
  String(value).trim().toLowerCase().replace(/\s+/g, '_');

const markerTypePaths = (typeInfo) => {
  const key = normalizeRuleToken(typeInfo.key);
  const main = normalizeRuleToken(typeInfo.category?.main ?? '');
  const sub = normalizeRuleToken(typeInfo.category?.sub ?? '');

  return [
    [key],
    [sub, key],
    [main, sub, key],
  ];
};

const ruleMatchesPath = (rule, markerPath) => {
  const parts = String(rule).split('.').map(normalizeRuleToken).filter(Boolean);
  if (parts.length !== markerPath.length) return false;
  return parts.every((part, index) => part === '*' || part === markerPath[index]);
};

const ruleMatchesType = (rule, typeInfo) =>
  markerTypePaths(typeInfo).some((markerPath) => ruleMatchesPath(rule, markerPath));

// Compare IDs before position deduplication. A type correction on an existing
// point must not make it appear in the newly added filter.
export function versionAdditions(markers, typeMap) {
  const additions = new Map();
  for (const { id, type } of markers) {
    if (previousIds.has(id) || !Object.hasOwn(typeMap, type)) continue;
    if (!rules.include.some((rule) => ruleMatchesType(rule, { ...typeMap[type], key: type }))) continue;
    if (!additions.has(type)) additions.set(type, []);
    additions.get(type).push(id);
  }
  return Object.fromEntries([...additions].sort(([a], [b]) => a.localeCompare(b))
    .map(([type, ids]) => [type, ids.sort((a, b) => a.localeCompare(b))]));
}
