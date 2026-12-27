import { z } from 'zod';

export interface Point {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;
const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in kilometres. */
export function haversineKm(a: Point, b: Point): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/** A random point within maxKm of center (uniform over the disc). */
export function randomPointNear(center: Point, maxKm: number): Point {
  const r = maxKm * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  const dLat = (r * Math.cos(theta)) / 111.32;
  const dLng = (r * Math.sin(theta)) / (111.32 * Math.cos(toRad(center.lat)));
  const lng = center.lng + dLng;
  return { lat: center.lat + dLat, lng: Math.abs(lng) > 180 ? lng - Math.sign(lng) * 360 : lng }; // wraps at the date line
}

/** Request-body schema for a coordinate. Redis GEO (Web Mercator) supports latitudes up to about 85 degrees. */
export const pointSchema = z.object({
  lat: z.number().min(-85).max(85),
  lng: z.number().min(-180).max(180),
});
