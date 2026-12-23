const EARTH_RADIUS_METERS = 6_371_000;

export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Ray-casting point-in-polygon check for GeoJSON-style `[lng, lat]` rings or `[lat, lng]` arrays.
 * Expects vertices as `{ lat: number; lng: number }[]`.
 */
export function isPointInPolygon(
  lat: number,
  lng: number,
  polygon: Array<{ lat: number; lng: number }>,
): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lng;
    const yi = polygon[i].lat;
    const xj = polygon[j].lng;
    const yj = polygon[j].lat;
    const intersect =
      yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Computes centroid and bounding radius (meters) for a polygon of `{ lat, lng }` vertices.
 */
export function computePolygonBounds(polygon: Array<{ lat: number; lng: number }>): {
  centerLat: number;
  centerLng: number;
  radiusMeters: number;
} {
  let sumLat = 0;
  let sumLng = 0;
  for (const pt of polygon) {
    sumLat += pt.lat;
    sumLng += pt.lng;
  }
  const centerLat = sumLat / polygon.length;
  const centerLng = sumLng / polygon.length;

  let maxDist = 20;
  for (const pt of polygon) {
    const d = haversineDistanceMeters(centerLat, centerLng, pt.lat, pt.lng);
    if (d > maxDist) maxDist = d;
  }

  return {
    centerLat,
    centerLng,
    radiusMeters: Math.min(15_000, Math.max(20, Math.round(maxDist))),
  };
}

/**
 * Approximate planar geodesic area in square meters using equirectangular projection
 * (accurate within < 0.2% at Dutse/city scale, used to disambiguate nested polygons).
 */
export function computePolygonAreaSqMeters(polygon: Array<{ lat: number; lng: number }>): number {
  if (polygon.length < 3) return 0;
  const meanLatRad =
    (polygon.reduce((acc, p) => acc + p.lat, 0) / polygon.length) * (Math.PI / 180);
  const metersPerDegLat = 111_132.954;
  const metersPerDegLng = 111_320 * Math.cos(meanLatRad);

  let area = 0;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const x1 = polygon[j].lng * metersPerDegLng;
    const y1 = polygon[j].lat * metersPerDegLat;
    const x2 = polygon[i].lng * metersPerDegLng;
    const y2 = polygon[i].lat * metersPerDegLat;
    area += x1 * y2 - x2 * y1;
  }
  return Math.abs(area) / 2;
}
