import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Config } from "../scripts/config.ts";
import { cacheSchema, validateConfig, resolveHomes, resolveVisits } from "../scripts/config.ts";
import budgets from "./budgets.json";
import { measure } from "./check.ts";
import { payloadViolations } from "./payload.ts";
import type { Check } from "./types.ts";
export function walk(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : [p];
      })
    : [];
}
/**
 * Budgets, privacy and integrity of the build in `dist/` and `src/generated/`,
 * against the visits it was made from. Fixture verification runs this on the
 * fictional visits, published.ts on the owner's.
 */
export function outputChecks(config: Config, geocache: unknown, authoredIn: string): Check[] {
  const checks: Check[] = [];
  const check = (...args: Parameters<typeof measure>) => void checks.push(measure(...args));
  const emitted = walk("dist");
  const generated = walk("src/generated");
  check(
    "budget.js",
    "budget",
    emitted
      .filter((p) => /\.m?js$/.test(p))
      .reduce((n, p) => n + gzipSync(readFileSync(p)).length, 0) ||
      Number.MAX_SAFE_INTEGER,
    budgets.jsGzip,
    "dist/assets/*.js and *.mjs: gzipped application budget; excessive dependencies or missing build",
    "bytes",
  );
  check(
    "budget.css",
    "budget",
    emitted
      .filter((p) => p.endsWith(".css"))
      .reduce((n, p) => n + statSync(p).size, 0) || Number.MAX_SAFE_INTEGER,
    budgets.css,
    "dist/assets/*.css: stylesheet bytes budget; oversized styles or missing output",
    "bytes",
  );
  check(
    "budget.fonts",
    "budget",
    walk("public/fonts").reduce(
      (n, p) => n + (p.endsWith(".woff2") ? statSync(p).size : 0),
      0,
    ) || Number.MAX_SAFE_INTEGER,
    budgets.fonts,
    "public/fonts/: self-hosted WOFF2 budget; missing fonts or extra subsets",
    "bytes",
  );
  check(
    "budget.geometry",
    "budget",
    generated
      .filter((p) => p.endsWith(".geojson"))
      .reduce((n, p) => n + gzipSync(readFileSync(p)).length, 0) ||
      Number.MAX_SAFE_INTEGER,
    budgets.geometryGzip,
    "src/generated/*.geojson: gzipped geometry budget; simplify selected boundaries",
    "bytes",
  );
  check(
    "budget.geometry-inline",
    "budget",
    ["countries", "regions"]
      .map((name) => `src/generated/${name}.geojson`)
      .filter(existsSync)
      .reduce((n, p) => n + gzipSync(readFileSync(p)).length, 0) ||
      Number.MAX_SAFE_INTEGER,
    budgets.geometryInlineGzip,
    "src/generated/{countries,regions}.geojson: coarse LODs embedded in style.json and fetched before the map exists; fine LODs load on zoom",
    "bytes",
  );
  try {
    const worker = readFileSync("dist/sw.js", "utf8");
    const shell = emitted
      .map((file) => file.replace(/^dist\//, ""))
      .filter((file) => file.startsWith("assets/") || file.startsWith("fonts/") || file.startsWith("sprites/"))
      .filter((file) => !file.endsWith(".txt"));
    const precache = JSON.parse(
      /const PRECACHE = (\[[^\n]*\]);/.exec(worker)?.[1] ?? "[]",
    ) as string[];
    const missing = shell.filter((file) => !precache.includes(file));
    const archives = precache.filter((file) => file.endsWith(".pmtiles"));
    check(
      "data.offline-shell",
      "data",
      missing.length + archives.length,
      0,
      `dist/sw.js: every shell asset precached and no tile archive precached; missing ${missing.join(", ") || "none"}; archives ${archives.join(", ") || "none"}`,
    );
  } catch (error) {
    check("data.offline-shell", "data", 1, 0, `dist/sw.js: ${String(error)}`);
  }
  check(
    "budget.largest-generated",
    "budget",
    generated.length
      ? Math.max(...generated.map((p) => statSync(p).size))
      : Number.MAX_SAFE_INTEGER,
    budgets.largestGenerated,
    "src/generated/: largest generated file; missing geometry or excessive detail",
    "bytes",
  );
  try {
    const problems: string[] = [];
    const cache = cacheSchema.parse(geocache);
    const validated = validateConfig(config, cache);
    const resolved = resolveVisits(validated, cache);
    const safeCoordinates = Object.fromEntries([
      ...resolved
        .filter((visit) => visit.coordinates)
        .map((visit) => [visit.id, visit.coordinates!]),
      ...resolveHomes(validated, cache).map((home) => [home.id, home.coordinates]),
    ]);
    for (const file of [...emitted, ...generated]) {
      if (!/\.(m?js|json|html|css|map|geojson)$/.test(file)) continue;
      const text = readFileSync(file, "utf8");
      problems.push(...payloadViolations(file, text, safeCoordinates));
      for (const visit of config.visits)
        if (visit.address && text.includes(visit.address))
          problems.push(`${file}: leaked address for ${visit.id}`);
    }
    check(
      "data.payload-purity",
      "data",
      problems.length,
      0,
      `dist/** and src/generated/places.json: allowlist violations ${problems.length}; ${problems.join("; ")}`,
    );
    const leakedCoordinates = problems.filter((problem) =>
      problem.includes("precision"),
    );
    const leaks = resolved.filter((p) => {
      const authored = config.visits.find((v) => v.id === p.id);
      if (
        !authored ||
        (authored.publishPrecision ?? config.publishPrecision ?? "city") ===
          "exact"
      )
        return false;
      return Object.values(cache).some((value) => {
        const entry = value as { coordinates: number[]; kind?: string };
        return (
          entry.kind === "address" &&
          JSON.stringify(entry.coordinates) === JSON.stringify(p.coordinates)
        );
      });
    });
    check(
      "data.city-precision",
      "data",
      leaks.length + leakedCoordinates.length,
      0,
      `dist/**, generated visits/places and style pin geometry: ${leaks.length + leakedCoordinates.length} unsafe coordinate values; ${leakedCoordinates.join("; ")}`,
    );
    const countries = JSON.parse(
      readFileSync("src/generated/countries.geojson", "utf8"),
    );
    const regions = JSON.parse(
      readFileSync("src/generated/regions.geojson", "utf8"),
    );
    const missing = resolved.filter(
      (p) =>
        !countries.features.some(
          (f: { properties: { country: string } }) =>
            f.properties.country === p.country,
        ) ||
        (p.region &&
          !regions.features.some(
            (f: { properties: { region: string } }) =>
              f.properties.region === p.region,
          )),
    );
    check(
      "data.integrity",
      "data",
      missing.length,
      0,
      `src/generated/: ${missing.length} missing country/region references; resolve all configured boundaries`,
    );
  } catch (error) {
    check(
      "data.integrity",
      "data",
      1,
      0,
      `${authoredIn} and src/generated/: threshold 0 errors; measured 1; ${String(error)}`,
    );
  }
  return checks;
}
