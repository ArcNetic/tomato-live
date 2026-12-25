/**
 * Helpers for accepting common spellings of a field before strict validation.
 * The brief doesn't fix every request body, so clients may send lat/latitude,
 * numbers as strings, and so on.
 */
export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** First defined value among the given field names. */
export const pick = (o: Obj, ...names: string[]) => names.map((n) => o[n]).find((v) => v !== undefined);

/** "12.5" -> 12.5; anything that isn't a numeric string is returned unchanged. */
export const num = (v: unknown) =>
  typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : v;

/** {latitude, longitude} / {lat, lon} / {location: {...}} -> {lat, lng} */
export function normalizePoint(value: unknown): unknown {
  if (!isObj(value)) return value;
  const nested = pick(value, 'location', 'position', 'coords');
  const p = isObj(nested) ? nested : value;
  return { lat: num(pick(p, 'lat', 'latitude')), lng: num(pick(p, 'lng', 'lon', 'long', 'longitude')) };
}
