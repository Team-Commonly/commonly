/**
 * The browser's time zone is in the EU, the EEA or another European country, or
 * can't be read. Only for how a visitor found us, the ref on a logged-out page
 * count included. Whether usage is recorded never depends on it, because someone
 * in Europe can switch that on. public/signup-source.js and
 * scripts/generate-seo-pages.mjs repeat the list; change all three together.
 */
export const inEurope = (): boolean => {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return !zone || /^(Europe\/|Atlantic\/(Canary|Madeira|Azores|Reykjavik)$|Africa\/Ceuta$|Asia\/(Nicosia|Famagusta)$|Arctic\/Longyearbyen$|America\/(Martinique|Guadeloupe|Cayenne|Marigot)$|Indian\/(Reunion|Mayotte)$|(Iceland|CET|EET|MET|WET)$)/.test(zone);
  } catch { return true; }
};
