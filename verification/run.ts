import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import fixtureManifest from "./fixtures/manifest.json";
import type { Check } from "./types.ts";
import config from "./fixtures/visits.ts";
import geocache from "./fixtures/geocache.json";
import { measure } from "./check.ts";
import { outputChecks, walk } from "./output.ts";
import { runtimeChecks } from "./runtime.ts";
import { styleChecks } from "./style.ts";
const started = Date.now();
const checks: Check[] = [];
const quick = process.argv.includes("--quick");
const check = (...args: Parameters<typeof measure>) => void checks.push(measure(...args));
function command(id: string, args: string[], file: string) {
  const result = spawnSync("npx", args, { encoding: "utf8", timeout: 45000 });
  check(
    id,
    "correctness",
    result.status === 0 ? 0 : 1,
    0,
    `${file}: threshold 0 command errors; measured ${result.status === 0 ? 0 : 1}. ${result.stdout} ${result.stderr} ${result.error?.message ?? ""}`,
  );
}
if (!quick) rmSync("src/generated", { recursive: true, force: true });
command("static.lint", ["eslint", "."], "eslint.config.js");
command(
  "unit.contracts",
  ["vitest", "run"],
  "verification/*.test.ts",
);
const build = spawnSync("npm", ["run", "build"], {
  encoding: "utf8",
  timeout: 45000,
  env: {
    ...process.env,
    ATLAS_FIXTURE: "1",
    VITE_BASEMAP: "bundled",
    VITE_BASE: "/atlas/",
  },
});
check(
  "data.fixture-build",
  "data",
  build.status === 0 ? 0 : 1,
  0,
  `scripts/build-geo.ts → dist/: threshold 0 build errors; measured ${build.status === 0 ? 0 : 1}. ${build.stdout} ${build.stderr}`,
);
try {
  const actual = createHash("sha256")
    .update(readFileSync("dist/tiles/basemap.pmtiles"))
    .digest("hex");
  check(
    "data.fixture-tiles",
    "data",
    actual === fixtureManifest.sha256 ? 0 : 1,
    0,
    `dist/tiles/basemap.pmtiles: expected committed SHA256 ${fixtureManifest.sha256}; measured ${actual}. Wrong archive staging breaks hermetic verification.`,
  );
} catch (error) {
  check(
    "data.fixture-tiles",
    "data",
    1,
    0,
    `dist/tiles/basemap.pmtiles: ${String(error)}`,
  );
}
command("static.types", ["tsc", "--noEmit"], "tsconfig.json");
try {
  checks.push(...styleChecks());
} catch (error) {
  check(
    "zoom.emitted-style",
    "correctness",
    1,
    0,
    `src/generated/style.json: ${String(error)}`,
  );
}
checks.push(...outputChecks(config, geocache, "verification/fixtures/visits.ts"));
if (!quick) {
  try {
    checks.push(...(await runtimeChecks()));
  } catch (error) {
    check(
      "runtime.harness",
      "correctness",
      1,
      0,
      `verification/runtime.ts: expected executable browser checks; ${String(error)}`,
    );
  }
}
let commit = "uncommitted";
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {
  /* An uninitialized repository has no commit identity. */
}
const baselinePath = "verification/baseline.json";
if (existsSync(baselinePath)) {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as {
    checks: Check[];
  };
  for (const c of checks) {
    const old = baseline.checks.find((b) => b.id === c.id);
    if (old) {
      c.baseline = old.metric;
      c.delta = c.metric - old.metric;
    }
  }
}
const metric = (id: string) => checks.find((c) => c.id === id)?.metric ?? null;
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const objective = {
  hardFailures: checks.filter(
    (c) =>
      ["correctness", "data", "a11y", "network"].includes(c.category) &&
      c.status === "fail",
  ).length,
  p95FrameMs: metric("perf.frametime.p95"),
  firstViewBytes: metric("network.first-view-bytes"),
  firstViewRequests: metric("network.first-view-requests"),
  visualDiffPixels: checks
    .filter((c) => c.category === "visual" && c.id !== "visual.nonblank-canvas")
    .reduce((n, c) => n + c.metric, 0),
  dependencies:
    Object.keys(pkg.dependencies ?? {}).length +
    Object.keys(pkg.devDependencies ?? {}).length,
  runtimeDependencies: Object.keys(pkg.dependencies ?? {}).length,
  sourceLines: [
    ...walk("src"),
    ...walk("scripts"),
    ...walk("verification"),
    ...walk("data"),
    "vite.config.ts",
    "eslint.config.js",
  ]
    .filter(
      (p) => /\.(ts|tsx|css|js|mjs|sh)$/.test(p) && !p.includes("/generated/"),
    )
    .reduce((n, p) => n + readFileSync(p, "utf8").split("\n").length, 0),
};
const report = {
  commit,
  timestamp: new Date().toISOString(),
  durationMs: Date.now() - started,
  checks,
  summary: {
    pass: checks.filter((c) => c.status === "pass").length,
    fail: checks.filter((c) => c.status === "fail").length,
    skip: checks.filter((c) => c.status === "skip").length,
    objective,
  },
};
mkdirSync("verification", { recursive: true });
writeFileSync("verification/report.json", JSON.stringify(report, null, 2));
if (process.argv.includes("--set-baseline")) {
  if (report.summary.fail)
    console.error(
      "Baseline refused: verification must pass before setting a metric baseline.",
    );
  else writeFileSync(baselinePath, JSON.stringify(report, null, 2));
}
console.table(
  checks.map(({ id, status, metric, unit, threshold, delta }) => ({
    id,
    status,
    metric,
    unit,
    threshold,
    delta,
  })),
);
console.table(objective);
for (const c of checks.filter((c) => c.unstable))
  console.warn(
    `UNSTABLE ${c.id}: median ${c.metric} ${c.unit}; spread ${c.spread} ${c.unit}. ${c.message}`,
  );
for (const c of checks.filter((c) => c.status === "fail"))
  console.error(
    `FAIL ${c.id}: ${c.message}; threshold ${c.comparator} ${c.threshold} ${c.unit}, measured ${c.metric} ${c.unit}`,
  );
process.exitCode = report.summary.fail ? 1 : 0;
