/** Date predicates shared by the build, the map filter and the directory. */
export type Dated = { date?: string; dateRange?: [string, string] };
export type TimeMode = "cumulative" | "only";
export const openStart = "0001-01-01";
export const openEnd = "9999-12-31";
/** Whether the text is a day that exists, as YYYY-MM-DD: the 45th of a month has that shape too. */
export function realDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}
export function dateBounds(value: Dated): [string, string] {
  if (value.date) return [value.date, value.date];
  return [value.dateRange?.[0] || openStart, value.dateRange?.[1] || openEnd];
}
export function isDated(value: Dated): boolean {
  return value.date !== undefined || value.dateRange !== undefined;
}
/**
 * 1 when the visit is lit for the selected position, else 0.
 * `through` is an ISO date or null for every visit. Cumulative means
 * "first visited by this date"; only means "under way during that month".
 * Undated visits are always lit.
 */
export function visibleAt(
  visit: Dated,
  through: string | null,
  mode: TimeMode = "cumulative",
): number {
  if (through === null || !isDated(visit)) return 1;
  const [start, end] = dateBounds(visit);
  if (mode === "cumulative") return start <= through ? 1 : 0;
  const month = through.slice(0, 7);
  // Lexical bounds: "-31" exceeds any real day and "-01" precedes it, so no calendar maths.
  return start <= `${month}-31` && end >= `${month}-01` ? 1 : 0;
}
/**
 * Where a date sits on a timeline of sorted dates: the latest one it has
 * reached, -1 before the first, and one past the last for every visit. A link
 * can carry any date, also one between two visits or since removed.
 */
export function timelineIndex(dates: string[], through: string | null, mode: TimeMode): number {
  if (through === null) return dates.length;
  const reached = dates.filter((date) => date <= through).length - 1;
  if (mode === "cumulative") return reached;
  // A month is lit as a whole, so a visit later in it is already under way.
  const month = through.slice(0, 7);
  if (dates[reached]?.startsWith(month)) return reached;
  const within = dates.findIndex((date) => date.startsWith(month));
  return within < 0 ? reached : within;
}
/**
 * A journey's day trips: the visits made from its stops within its dates. A
 * second day out to the same town is a second day trip.
 */
export const journeyDayTrips = <Visit extends Dated & { from?: string }>(
  { stops, start, end }: { stops: string[]; start: string; end: string },
  visits: readonly Visit[],
): Visit[] =>
  visits.filter((visit) => {
    const [day] = dateBounds(visit);
    return visit.from !== undefined && stops.includes(visit.from) && start <= day && day <= end;
  });
/** Whole nights between the range endpoints; undefined for single days and open ranges. */
export function nights(visit: Dated): number | undefined {
  if (!visit.dateRange || !visit.dateRange[0] || !visit.dateRange[1]) return undefined;
  const [start, end] = visit.dateRange;
  const days = Math.round(
    (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000,
  );
  return days > 0 ? days : undefined;
}
