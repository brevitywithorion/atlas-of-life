/**
 * Audits the owner's build, the one that is published, with the checks the
 * fixture build passes: `npm run build && npm run verify:published`. It reads
 * what is in `dist/`, so what CI checked is exactly what it deploys.
 */
import geocache from "../data/geocache.json";
import config from "../data/visits.ts";
import { outputChecks } from "./output.ts";
const checks = outputChecks(config, geocache, "data/visits.ts");
console.table(checks.map(({ id, status, metric, unit, threshold }) => ({ id, status, metric, unit, threshold })));
const failed = checks.filter((check) => check.status === "fail");
for (const { id, message, metric, unit, threshold } of failed)
  console.error(`FAIL ${id}: ${message}; threshold ${threshold} ${unit}, measured ${metric} ${unit}`);
process.exitCode = failed.length ? 1 : 0;
