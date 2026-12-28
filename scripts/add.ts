import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import authoredConfig from "../data/visits.ts";
import { buildQuery, queryKey, validateConfig } from "./config.ts";
import { cachePath, geocodeConfig, readCache, replaceFile, writeCache } from "./geocode.ts";
import { duplicateOf, insertVisit, parseVisitArgs, type AuthoredVisit } from "./authoring.ts";

export const configPath = fileURLToPath(new URL("../data/visits.ts", import.meta.url));

/**
 * Finds the visits' coordinates, then appends them to data/visits.ts. A place
 * that cannot be found leaves data/visits.ts as it was, so the build still
 * works and the same command can be run again.
 */
export async function commitVisits(
  visits: AuthoredVisit[],
  options: { dryRun: boolean; geocode: boolean },
  { config: visitsFile, cache: cacheFile, authored } = { config: configPath, cache: cachePath, authored: authoredConfig },
): Promise<void> {
  const extended = async () => visits.reduce(insertVisit, await readFile(visitsFile, "utf8"));
  const source = await extended();
  const config = validateConfig({ ...authored, visits: [...authored.visits, ...visits] });
  if (options.dryRun) {
    console.log(source.slice(source.length - Math.min(source.length, 600 + 200 * visits.length)));
    console.log("Dry run: data/visits.ts unchanged.");
    return;
  }
  const cache = options.geocode ? await readCache(cacheFile) : {};
  if (options.geocode)
    await geocodeConfig(config, cache, (found) => writeCache(cacheFile, found)).catch((error: unknown) => {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nNothing was added to data/visits.ts. Places already found are kept, so running the command again continues from here.`,
        { cause: error },
      );
    });
  // Read again: a long import leaves time to edit the file by hand meanwhile.
  await replaceFile(visitsFile, await extended());
  console.log(`Added ${visits.length} ${visits.length === 1 ? "visit" : "visits"} to data/visits.ts`);
  if (!options.geocode) {
    console.log("Skipped geocoding; run NOMINATIM_CONTACT=you@example.org npm run geocode before building.");
    return;
  }
  for (const visit of config.visits.slice(-visits.length)) {
    const entry = cache[queryKey(buildQuery(visit, "city"))];
    console.log(
      `${visit.id}: ${visit.city}, ${visit.country} → ${entry ? `${entry.coordinates[1]}, ${entry.coordinates[0]}${entry.region ? ` (${entry.region})` : ""}` : "no city result"}`,
    );
  }
  console.log("Next: npm run build, then commit data/visits.ts, data/geocache.json and data/sources.json.");
}

async function main() {
  const { visit, dryRun, geocode } = parseVisitArgs(process.argv.slice(2));
  const existing = duplicateOf(authoredConfig, visit);
  if (existing)
    throw new Error(`Refusing a duplicate: ${existing.city}, ${existing.country} with the same dates already exists`);
  await commitVisits([visit], { dryRun, geocode });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
