import type { Place, PublicVisit } from "./data";
import { placeKey } from "./place-key";
import { journeyDayTrips } from "./time";
/** The published visits by the place they were to and the base they were made from. */
export function indexVisits(visits: readonly PublicVisit[], places: readonly Place[]) {
  const visitsByPlace = new Map<string, PublicVisit[]>();
  const placeByVisit = new Map<string, Place>();
  /** Day-trip visits by the place or home they were made from, in date order. */
  const dayTripsByBase = new Map<string, PublicVisit[]>();
  const placeByKey = new Map(places.map((place) => [placeKey(place), place]));
  for (const visit of visits) {
    if (!visit.visitCount) continue;
    const place = placeByKey.get(placeKey(visit));
    if (place) {
      let group = visitsByPlace.get(place.id);
      if (!group) {
        group = [];
        visitsByPlace.set(place.id, group);
      }
      group.push(visit);
      placeByVisit.set(visit.id, place);
    }
  }
  for (const visit of [...visits].sort((a, b) =>
    (a.date ?? a.dateRange?.[0] ?? "").localeCompare(b.date ?? b.dateRange?.[0] ?? ""),
  )) {
    if (!visit.from || !placeByVisit.has(visit.id)) continue;
    dayTripsByBase.set(visit.from, [...(dayTripsByBase.get(visit.from) ?? []), visit]);
  }
  const dayTrips = [...dayTripsByBase.values()].flat();
  /** Counted as visits, as "By the numbers" does; the itinerary lists each place once per stop. */
  const tripDayTrips = (trip: { stops: string[]; start: string; end: string }) =>
    journeyDayTrips(trip, dayTrips).length;
  return { visitsByPlace, placeByVisit, dayTripsByBase, tripDayTrips };
}
