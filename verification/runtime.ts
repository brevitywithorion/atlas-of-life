import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type Browser } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import type { Check } from "./types";
import { startServer, type VerificationServer } from "./server";
import {
  camera,
  collectTrace,
  frameDurations,
  instrument,
  percentile,
  ready,
  settle,
  type AtlasWindow,
  type NetworkLog,
} from "./browser";

interface Place {
  coordinates: [number, number];
  id: string;
  label: string;
  date?: string;
  dateRange?: { start: string; end: string } | [string, string];
}
interface Budgets {
  firstViewBytes: number;
  firstViewRequests: number;
  frameP95: number;
  longFrames: number;
  idleMs: number;
  heapBytes: number;
  visualDiff: number;
  fcpWarmMs: number;
  fcpColdMs: number;
  layoutShift: number;
}
const viewport = { width: 1440, height: 900 };
const artifacts = "verification/artifacts";
const baselineDirectory = "verification/baselines";
const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

export async function runtimeChecks(approve = false): Promise<Check[]> {
  const checks: Check[] = [];
  const record = (
    id: string,
    category: Check["category"],
    metric: number,
    unit: string,
    threshold: number,
    message: string,
    comparator: Check["comparator"] = "lte",
    extra: Partial<Check> = {},
  ) => {
    const passes =
      Number.isFinite(metric) &&
      Number.isFinite(threshold) &&
      (comparator === "lte"
        ? metric <= threshold
        : comparator === "gte"
          ? metric >= threshold
          : metric === threshold);
    checks.push({
      id,
      category,
      status: passes ? "pass" : "fail",
      metric,
      unit,
      threshold,
      comparator,
      message,
      ...extra,
    });
  };
  const failed = (id: string, category: Check["category"], error: unknown) =>
    record(id, category, 1, "errors", 0, describe(error), "eq");
  const run = async (
    id: string,
    category: Check["category"],
    action: () => Promise<void>,
  ) => {
    try {
      await action();
    } catch (error) {
      failed(id, category, error);
    }
  };
  let budgets: Budgets;
  try {
    budgets = JSON.parse(
      await readFile("verification/budgets.json", "utf8"),
    ) as Budgets;
    for (const key of [
      "firstViewBytes",
      "firstViewRequests",
      "frameP95",
      "longFrames",
      "idleMs",
      "heapBytes",
      "visualDiff",
      "fcpWarmMs",
      "fcpColdMs",
      "layoutShift",
    ] as const) {
      if (!Number.isFinite(budgets[key]))
        throw new Error(`verification/budgets.json missing finite ${key}`);
    }
  } catch (error) {
    failed("runtime.budgets", "correctness", error);
    return checks;
  }
  try {
    await access("dist/index.html");
  } catch (error) {
    failed(
      "runtime.dist",
      "correctness",
      `dist/index.html missing: build the application before browser verification. ${describe(error)}`,
    );
    return checks;
  }
  await mkdir(artifacts, { recursive: true });
  let server: VerificationServer | undefined;
  let browser: Browser | undefined;
  let networkLog: NetworkLog | undefined;
  try {
    server = await startServer();
    browser = await chromium.launch({
      headless: true,
      ignoreDefaultArgs: ["--disable-gpu"],
      args: [
        "--enable-gpu",
        "--ignore-gpu-blocklist",
        "--enable-webgl",
        "--force-color-profile=srgb",
      ],
    });
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      locale: "en-GB",
      timezoneId: "UTC",
      colorScheme: "dark",
      reducedMotion: "no-preference",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const { cdp, log } = await instrument(context, page, server.origin);
    networkLog = log;
    const url = `${server.origin}/atlas/?deterministic=1`;
    await cdp.send("Network.clearBrowserCache");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    const navigation = await page.goto(url, { waitUntil: "load" });
    if (!navigation || navigation.status() !== 200)
      throw new Error(
        `GET ${url}: HTTP ${navigation?.status() ?? "no response"}`,
      );
    const firstIdle = await ready(page);
    record(
      "runtime.contract",
      "correctness",
      0,
      "errors",
      0,
      "dist/index.html exposes window.__atlas.map/select/reset and a loaded map under /atlas/.",
      "eq",
    );
    record(
      "runtime.fixture-idle",
      "performance",
      firstIdle,
      "ms",
      budgets.idleMs,
      `Deterministic fixture map loaded + fonts ready + idle; normal startup is measured separately.`,
    );
    record(
      "network.first-view-bytes",
      "network",
      log.bytes,
      "bytes",
      budgets.firstViewBytes,
      "CDP Network.loadingFinished encodedDataLength summed for cold first view, including response headers.",
    );
    record(
      "network.first-view-requests",
      "network",
      log.requests,
      "requests",
      budgets.firstViewRequests,
      "CDP Network.requestWillBeSent count through cold first-view idle.",
    );
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 150,
      downloadThroughput: 200000,
      uploadThroughput: 93750,
      connectionType: "cellular4g",
    });
    await page.goto(`${server.origin}/atlas/`, { waitUntil: "load" });
    await page.waitForFunction(
      () => (window as unknown as AtlasWindow).__atlas?.firstIdleMs > 0,
    );
    const cold = await page.evaluate(
      () => (window as unknown as AtlasWindow).__atlasMetrics,
    );
    if (cold.fcp === null)
      failed(
        "performance.fcp-cold",
        "performance",
        "No first-contentful-paint PerformanceEntry on cold navigation",
      );
    else
      record(
        "performance.fcp-cold",
        "performance",
        cold.fcp,
        "ms",
        budgets.fcpColdMs,
        "Cache disabled, CDP 4G: 150ms RTT, 1.6Mbps down; navigation-relative first-contentful-paint.",
      );
    record(
      "performance.cls",
      "performance",
      cold.cls,
      "score",
      budgets.layoutShift,
      "Buffered layout-shift entries excluding recent user input through first idle.",
    );
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await page.goto(url, { waitUntil: "load" });
    await ready(page);
    await run("runtime.gpu", "correctness", async () => {
      const info = await page.evaluate(() => {
        const canvas = (
          window as unknown as AtlasWindow
        ).__atlas.map.getCanvas();
        const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
        if (!gl) throw new Error("Map canvas has no WebGL context");
        const extension = gl.getExtension("WEBGL_debug_renderer_info");
        if (!extension)
          throw new Error(
            "WEBGL_debug_renderer_info unavailable; GPU renderer cannot be verified",
          );
        return String(gl.getParameter(extension.UNMASKED_RENDERER_WEBGL));
      });
      record(
        "runtime.gpu",
        "correctness",
        /swiftshader|llvmpipe|software rasterizer/i.test(info) ? 1 : 0,
        "software renderers",
        0,
        `Chromium ${browser?.version()}; WebGL renderer: ${info}`,
        "eq",
      );
    });
    await run("visual.nonblank-canvas", "visual", async () => {
      const canvas = page.locator(".maplibregl-canvas");
      const image = PNG.sync.read(await canvas.screenshot());
      const colors = new Set<number>();
      for (let offset = 0; offset < image.data.length; offset += 16) {
        const [red, green, blue] = image.data.subarray(offset, offset + 3);
        colors.add(((red >> 4) << 8) | ((green >> 4) << 4) | (blue >> 4));
      }
      record(
        "visual.nonblank-canvas",
        "visual",
        colors.size,
        "quantized colors",
        8,
        `Actual WebGL canvas screenshot ${image.width}×${image.height}; 4-bit RGB sampled every fourth pixel.`,
        "gte",
      );
    });
    const screenshot = async (name: string) => {
      await settle(page);
      // On the first city view, line pixels can change on a render after idle.
      // Flush a subsequent render, rather than retrying pixel comparisons.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
      await settle(page);
      const actual = await page.screenshot({
        animations: "disabled",
        caret: "hide",
      });
      const actualPath = `${artifacts}/${name}.actual.png`;
      const baselinePath = `${baselineDirectory}/${name}.png`;
      await writeFile(actualPath, actual);
      if (approve) {
        await mkdir(baselineDirectory, { recursive: true });
        await writeFile(baselinePath, actual);
      }
      let expectedBytes: Buffer;
      try {
        expectedBytes = await readFile(baselinePath);
      } catch (error) {
        throw new Error(
          `Missing approved baseline ${baselinePath}; actual ${actualPath}; only npm run verify:approve creates baselines. ${describe(error)}`,
          { cause: error },
        );
      }
      const expected = PNG.sync.read(expectedBytes);
      const observed = PNG.sync.read(actual);
      if (
        expected.width !== observed.width ||
        expected.height !== observed.height
      )
        throw new Error(
          `${baselinePath} dimensions ${expected.width}×${expected.height} differ from ${actualPath} ${observed.width}×${observed.height}`,
        );
      const diff = new PNG({ width: observed.width, height: observed.height });
      const different = pixelmatch(
        expected.data,
        observed.data,
        diff.data,
        observed.width,
        observed.height,
        { threshold: 0, includeAA: true },
      );
      const diffPath = `${artifacts}/${name}.diff.png`;
      await writeFile(diffPath, PNG.sync.write(diff));
      record(
        `visual.${name}`,
        "visual",
        different,
        "different pixels",
        budgets.visualDiff,
        `${approve ? "Explicit approval wrote baseline. " : ""}${baselinePath} vs ${actualPath}; exact pixelmatch including anti-aliasing, diff ${diffPath}; Chromium ${browser?.version()}, viewport ${JSON.stringify(page.viewportSize())}, DPR 1.`,
      );
    };
    const axe = async (name: string) => {
      const result = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      const filename = `${artifacts}/axe-${name}.json`;
      await writeFile(filename, JSON.stringify(result, null, 2));
      record(
        `a11y.${name}`,
        "a11y",
        result.violations.length,
        "violations",
        0,
        `${filename}: ${result.violations.map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`).join("; ") || "No WCAG A/AA violations"}`,
        "eq",
      );
    };
    await run("a11y.initial", "a11y", () => axe("initial"));
    await run("visual.globe", "visual", () => screenshot("globe"));
    await run("interaction.country", "correctness", async () => {
      await camera(page, [10, 51], 3);
      const target = await page.evaluate(() => {
        const map = (window as unknown as AtlasWindow).__atlas.map;
        const before = {
          zoom: map.getZoom(),
          center: map.getCenter().toArray(),
        };
        const bounds = map.getCanvas().getBoundingClientRect();
        for (let y = 80; y < bounds.height - 80; y += 12)
          for (let x = 80; x < bounds.width - 80; x += 12) {
            if (
              document.elementFromPoint(bounds.left + x, bounds.top + y) !==
              map.getCanvas()
            )
              continue;
            const features = map.queryRenderedFeatures([x, y]);
            const country = features.find(
              (feature) =>
                ["Polygon", "MultiPolygon"].includes(feature.geometry.type) &&
                feature.layer.id === "countries" &&
                feature.properties.country === "DE",
            );
            if (country)
              return {
                x: bounds.left + x,
                y: bounds.top + y,
                before,
                layer: country.layer.id,
              };
          }
        throw new Error(
          "No rendered DE country polygon found in map.queryRenderedFeatures; country click cannot be exercised",
        );
      });
      await page.mouse.click(target.x, target.y);
      await page.waitForFunction((before) => {
        const map = (window as unknown as AtlasWindow).__atlas.map;
        const center = map.getCenter().toArray();
        return (
          Math.abs(map.getZoom() - before.zoom) > 0.1 ||
          Math.hypot(
            center[0] - before.center[0],
            center[1] - before.center[1],
          ) > 0.1
        );
      }, target.before);
      await settle(page);
      record(
        "interaction.country",
        "correctness",
        0,
        "errors",
        0,
        `Real pointer click on rendered DE polygon in layer ${target.layer} changed camera.`,
        "eq",
      );
    });
    await run("visual.country", "visual", () => screenshot("country"));
    await run("visual.region", "visual", async () => {
      await camera(page, [11.5, 48.5], 6);
      await screenshot("region");
    });
    await run("visual.city", "visual", async () => {
      await camera(page, [13.405, 52.52], 10);
      await screenshot("city");
    });
    await page.getByRole("button", { name: "Browse places", exact: true }).click();
    await page.getByRole("button", { name: /^All places/ }).click();
    const buttons = page.locator("[data-place-id]");
    const ids = await buttons.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-place-id") ?? ""),
    );
    const first = ids[0];
    if (!first)
      throw new Error(
        "No [data-place-id] controls exist; cannot exercise selection, keyboard, caption or deep link",
      );
    const places = JSON.parse(
      await readFile("src/generated/places.json", "utf8"),
    ) as Place[];
    const expectedLabel = places.find((place) => place.id === first)?.label;
    if (!expectedLabel)
      throw new Error(
        `src/generated/places.json has no label for rendered place ${first}`,
      );
    await page.getByRole("button", { name: "Close places", exact: true }).click();
    await run("interaction.pin-caption", "correctness", async () => {
      const pin = await page.evaluate((id) => {
        const map = (window as unknown as AtlasWindow).__atlas.map;
        const point = map.project([13.405, 52.52]);
        if (
          !map
            .queryRenderedFeatures(point, { layers: ["pins"] })
            .some((feature) => feature.id === id)
        )
          throw new Error(
            `No rendered pin ${id} at fixture Berlin coordinates`,
          );
        const canvas = map.getCanvas().getBoundingClientRect();
        return { x: canvas.left + point.x, y: canvas.top + point.y };
      }, first);
      await page.mouse.click(pin.x, pin.y);
      const dialog = page.getByRole("dialog", { name: "Place", exact: true });
      await dialog.waitFor({ state: "visible" });
      const text = await dialog.innerText();
      if (!text.includes(expectedLabel))
        throw new Error(
          `Place dialog after selecting ${first} must contain ${expectedLabel}; actual: ${text}`,
        );
      record(
        "interaction.pin-caption",
        "correctness",
        0,
        "errors",
        0,
        `Pointer selected ${first}; visible Place dialog: ${text}`,
        "eq",
      );
      await run("a11y.caption", "a11y", () => axe("caption"));
      await run("visual.caption", "visual", () => screenshot("caption"));
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      const focused = await page.evaluate(() => document.activeElement?.tagName);
      record(
        "a11y.escape-focus-return",
        "a11y",
        focused === "CANVAS" ? 0 : 1,
        "errors",
        0,
        `Escape closes the pointer-opened Place dialog and returns focus to the map; actual=${focused}`,
        "eq",
      );
    });
    await run("a11y.chronological-tab", "a11y", async () => {
      const date = (place: Place) =>
        place.date ??
        (Array.isArray(place.dateRange)
          ? place.dateRange[0]
          : place.dateRange?.start) ??
        "";
      if (
        !Array.isArray(places) ||
        places.some((place) => !place.id || !date(place))
      )
        throw new Error(
          "src/generated/places.json must contain dated places for an independently derived chronological keyboard order",
        );
      const expected = [...places]
        .sort(
          (left, right) =>
            date(left).localeCompare(date(right)) ||
            left.id.localeCompare(right.id),
        )
        .map((place) => place.id);
      await page.evaluate(() =>
        (window as unknown as AtlasWindow).__atlas.reset(),
      );
      await settle(page);
      await page.getByRole("button", { name: "Browse places", exact: true }).click();
      await page.getByRole("button", { name: /^All places/ }).click();
      await page.getByRole("searchbox", { name: "Search places" }).focus();
      const observed: string[] = [];
      // The directory lists a page at a time; the keyboard path to the rest
      // runs through its "Next places" control, which Tab reaches after the
      // last entry of the page.
      for (
        let count = 0;
        count < 100 && observed.length < expected.length;
        count += 1
      ) {
        await page.keyboard.press("Tab");
        const focused = await page.evaluate(() => ({
          id: document.activeElement?.getAttribute("data-place-id"),
          label: document.activeElement?.getAttribute("aria-label"),
        }));
        if (focused.id) observed.push(focused.id);
        if (focused.label === "Next places") {
          const first = await page.evaluate(
            () => document.querySelector("[data-place-id]")?.getAttribute("data-place-id"),
          );
          await page.keyboard.press("Enter");
          await page.waitForFunction(
            (previous) =>
              document.querySelector("[data-place-id]")?.getAttribute("data-place-id") !== previous,
            first,
          );
        }
      }
      record(
        "a11y.chronological-tab",
        "a11y",
        JSON.stringify(observed) === JSON.stringify(expected) ? 0 : 1,
        "order mismatches",
        0,
        `src/generated/places.json expected ${expected.join(" → ")}; actual keyboard Tab ${observed.join(" → ")}`,
        "eq",
      );
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Place", exact: true });
      await dialog.waitFor({ state: "visible" });
      const activated = observed[observed.length - 1];
      const label = places.find((place) => place.id === activated)?.label;
      const caption = await dialog.innerText();
      record(
        "a11y.keyboard-activation",
        "a11y",
        label && caption.includes(label) ? 0 : 1,
        "errors",
        0,
        `Enter on ${activated} opens matching caption; expected ${label}, actual ${caption}`,
        "eq",
      );
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      const returned = await page.evaluate(() =>
        document.activeElement?.getAttribute("aria-label"),
      );
      record(
        "a11y.keyboard-focus-return",
        "a11y",
        returned === "Browse places" ? 0 : 1,
        "errors",
        0,
        `Escape after keyboard activation returns focus to Browse places; actual=${returned}`,
        "eq",
      );
    });
    await run("interaction.timeline", "correctness", async () => {
      const slider = page.getByRole("slider", { name: /^Visited/ });
      await camera(page, [-0.1276, 51.5072], 10);
      const point = await page.evaluate(() => {
        const map = (window as unknown as AtlasWindow).__atlas.map;
        const p = map.project([-0.1276, 51.5072]);
        const box = map.getCanvas().getBoundingClientRect();
        return {
          x: Math.round(box.left + p.x) - 8,
          y: Math.round(box.top + p.y) - 8,
          width: 16,
          height: 16,
        };
      });
      const before = PNG.sync.read(await page.screenshot({ clip: point }));
      await slider.focus();
      await slider.press("Home");
      await settle(page);
      const after = PNG.sync.read(await page.screenshot({ clip: point }));
      await writeFile(
        `${artifacts}/timeline-before.png`,
        PNG.sync.write(before),
      );
      await writeFile(`${artifacts}/timeline-after.png`, PNG.sync.write(after));
      const center = (8 * 16 + 8) * 4;
      const drop = before.data[center] - after.data[center];
      record(
        "interaction.timeline",
        "correctness",
        drop,
        "red-channel drop",
        80,
        `src/generated/style.json: London pin must visibly extinguish at the earliest scrubber position (2019); center red ${before.data[center]} → ${after.data[center]}. Missing promoteId/feature-state binding leaves the pin lit.`,
        "gte",
      );
      await run("a11y.timeline", "a11y", () => axe("timeline"));
      await slider.press("End");
    });
    const firstDate = (place: Place) =>
      place.date ??
      (Array.isArray(place.dateRange) ? place.dateRange[0] : place.dateRange?.start) ??
      "";
    await run("offline.archive", "correctness", async () => {
      // Bundled fixture: save the archive, register the worker, go offline, reload, render.
      const offlinePage = await context.newPage();
      await offlinePage.addInitScript(
        'globalThis.__name = (target, value) => Object.defineProperty(target, "name", {value, configurable:true});',
      );
      const offlineCdp = await context.newCDPSession(offlinePage);
      await offlineCdp.send("Network.enable");
      await offlinePage.goto(`${server!.origin}/atlas/`, { waitUntil: "load" });
      await ready(offlinePage);
      await offlinePage.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        if (!registration.active) throw new Error("Service worker not active");
      });
      await offlinePage.waitForFunction(async () => {
        const keys = await caches.keys();
        if (!keys.some((key) => key.startsWith("atlas-shell-"))) return false;
        const cache = await caches.open(keys.find((key) => key.startsWith("atlas-shell-"))!);
        return (await cache.keys()).length > 5;
      });
      await offlinePage.locator(".attribution summary").click();
      await offlinePage.getByRole("button", { name: "Save the map for offline use" }).click();
      await offlinePage.getByText(/Map saved for offline use/).waitFor({ timeout: 60000 });
      await offlineCdp.send("Network.emulateNetworkConditions", {
        offline: true,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      await offlinePage.reload({ waitUntil: "load" });
      await ready(offlinePage);
      await camera(offlinePage, [13.405, 52.52], 10);
      const pins = await offlinePage.evaluate(
        () => (window as unknown as AtlasWindow).__atlas.map.queryRenderedFeatures({ layers: ["pins"] }).length,
      );
      const tiles = await offlinePage.evaluate(
        () => (window as unknown as AtlasWindow).__atlas.map.queryRenderedFeatures({ layers: ["overview-earth"] }).length,
      );
      await offlineCdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      await offlinePage.evaluate(async () => {
        for (const key of await caches.keys()) await caches.delete(key);
        for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
      });
      await offlinePage.close();
      record(
        "offline.archive",
        "correctness",
        pins > 0 && tiles > 0 ? 0 : 1,
        "errors",
        0,
        `Offline reload after saving the bundled archive rendered ${pins} pins and ${tiles} basemap earth features from the worker caches.`,
        "eq",
      );
    });
    await run("archive.recovery", "correctness", async () => {
      // The host answers ranges with the whole archive until the viewer tries again.
      const recovery = await context.newPage();
      let healthy = false;
      let refused = 0;
      await recovery.route("**/*.pmtiles", (route) => {
        if (healthy) return route.continue();
        if (route.request().method() === "GET") refused++;
        return route.fulfill({
          status: 200,
          contentType: "application/vnd.pmtiles",
          body: Buffer.alloc(1_000_000),
        });
      });
      await recovery.goto(url, { waitUntil: "load" });
      const alert = recovery.getByRole("alert");
      await alert.waitFor();
      healthy = true;
      await recovery.getByRole("button", { name: "Try again" }).click();
      await alert.waitFor({ state: "detached" });
      await ready(recovery);
      // The style reads the archive through two sources; both have to come back.
      await camera(recovery, [10, 50], 3);
      const [basemap, overview] = await recovery.evaluate(() => {
        const features = (window as unknown as AtlasWindow).__atlas.map.queryRenderedFeatures();
        return ["basemap", "overview"].map((id) => features.filter((feature) => feature.source === id).length);
      });
      const alerts = await alert.count();
      await recovery.close();
      record(
        "archive.recovery",
        "correctness",
        refused === 3 && basemap! > 0 && overview! > 0 && alerts === 0 ? 0 : 1,
        "errors",
        0,
        `The header was asked for ${refused} times (expected 3) before the page offered "Try again"; afterwards ${basemap} basemap and ${overview} overview features rendered and ${alerts} alerts remained.`,
        "eq",
      );
    });
    await run("network.recovery", "correctness", async () => {
      // Its own context: the failures are intended, and must not count as browser errors.
      const shakyContext = await browser!.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: "en-GB",
        timezoneId: "UTC",
        colorScheme: "dark",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      // tsx names the helpers it ships into the page; give them the function they call.
      await shakyContext.addInitScript("globalThis.__name = (value) => value");
      const shaky = await shakyContext.newPage();
      shaky.setDefaultTimeout(10_000);
      const dropped = { tile: 0, borders: 0 };
      let down = false;
      await shaky.route("**/*.pmtiles", (route) => {
        // The header comes first; the request after it is a directory or a tile.
        const first = route.request().headers().range?.startsWith("bytes=0-");
        if (!down && (first || dropped.tile > 0)) return route.continue();
        dropped.tile++;
        return route.abort();
      });
      let fine = "";
      await shaky.route("**/regions-fine*", async (route) => {
        if (dropped.borders++ === 0) return route.abort();
        const response = await route.fetch();
        fine = JSON.stringify(await response.json());
        return route.fulfill({ response });
      });
      await shaky.goto(url, { waitUntil: "load" });
      const alert = shaky.getByRole("alert");
      const started = Date.now();
      while (!fine && Date.now() - started < 10_000) await shaky.waitForTimeout(100);
      await ready(shaky);
      // MapLibre never answers getData() once a load has failed.
      const refined = fine && await shaky.evaluate(async () => {
        const source = (window as unknown as AtlasWindow).__atlas.map.getSource("regions");
        return JSON.stringify(await (source as import("maplibre-gl").GeoJSONSource).getData());
      });
      const brief = await alert.count();
      // A longer outage is reported. It ends when the browser is back online, or on request.
      const basemap: number[] = [];
      for (const [center, end] of [
        [[10, 50], () => shaky.evaluate(() => void dispatchEvent(new Event("online")))],
        [[100, 20], () => shaky.getByRole("button", { name: "Try again" }).click()],
      ] as [[number, number], () => Promise<void>][]) {
        down = true;
        await shaky.evaluate((to) => {
          (window as unknown as AtlasWindow).__atlas.map.jumpTo({ center: to, zoom: 3 });
        }, center);
        await alert.waitFor();
        down = false;
        await end();
        await alert.waitFor({ state: "detached" });
        await ready(shaky);
        basemap.push(
          await shaky.evaluate(
            () =>
              (window as unknown as AtlasWindow).__atlas.map
                .queryRenderedFeatures()
                .filter((feature) => feature.source === "basemap" && feature.sourceLayer === "water").length,
          ),
        );
      }
      const lasting = await alert.count();
      await shakyContext.close();
      record(
        "network.recovery",
        "correctness",
        brief + lasting === 0 && fine !== "" && refined === fine && basemap.every((count) => count > 0) ? 0 : 1,
        "errors",
        0,
        `After one dropped tile and one dropped geometry request ${brief} alerts remained and fine borders were ${fine !== "" && refined === fine ? "" : "not "}drawn; after two outages ${lasting} alerts remained, with ${basemap.join(" and ")} water features drawn.`,
        "eq",
      );
    });
    await run("a11y.numbers", "a11y", async () => {
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      await page.getByRole("button", { name: "By the numbers", exact: true }).click();
      const panel = page.getByRole("region", { name: "By the numbers", exact: true });
      await panel.waitFor({ state: "visible" });
      const opened = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
      await axe("numbers");
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "hidden" });
      const returned = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
      record(
        "a11y.numbers-focus",
        "a11y",
        opened === "Close numbers" && returned === "By the numbers" ? 0 : 1,
        "errors",
        0,
        `Opening the numbers panel focuses its close control (${opened}); Escape returns focus to the count (${returned}).`,
        "eq",
      );
    });
    await run("a11y.caption-focus", "a11y", async () => {
      const errors: string[] = [];
      const focused = () =>
        page.evaluate(() => {
          const active = document.activeElement;
          return active?.getAttribute("aria-label") ?? active?.textContent ?? "";
        });
      const title = () => page.locator(".place-caption h2").innerText();
      const expectFocus = async (when: string, wanted: string) => {
        const found = await focused();
        if (found !== wanted) errors.push(`${when}: ${found || "nothing"} instead of ${wanted}`);
      };
      const step = page.locator(".caption-steps span");
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      await page.evaluate((id) => (window as unknown as AtlasWindow).__atlas.select(id), first);
      await page.locator(".place-caption").waitFor({ state: "visible" });
      await expectFocus("opening", "Close place label");
      // Enter alone walks to either end, where the button that was used is disabled.
      for (const [name, last, back] of [
        ["Next visit", places.length, "ArrowLeft"],
        ["Previous visit", 1, "ArrowRight"],
      ] as const) {
        const button = page.getByRole("button", { name, exact: true });
        await button.focus();
        for (let presses = 1; presses < places.length; presses += 1) {
          await page.keyboard.press("Enter");
          if (!(await step.isVisible())) throw new Error(`${name}: Enter closed the caption after ${presses} presses`);
          if (await button.isEnabled()) await expectFocus(`${name} at ${await step.innerText()}`, name);
        }
        const end = await step.innerText();
        if (end !== `Visit ${last} of ${places.length}`) errors.push(`${name} ended at ${end}`);
        await expectFocus(`the end of ${name}`, await title());
        await page.keyboard.press(back);
        if ((await step.innerText()) === end) errors.push(`${back} does nothing from the heading`);
        await page.keyboard.press(back === "ArrowLeft" ? "ArrowRight" : "ArrowLeft");
      }
      // A link inside the caption goes with the place it belongs to.
      await page.evaluate(() => (window as unknown as AtlasWindow).__atlas.select("paris-2021"));
      await page.locator(".caption-link").first().focus();
      await page.keyboard.press("Enter");
      await expectFocus("following a link", await title());
      if ((await title()) !== "Versailles") errors.push(`the link led to ${await title()}`);
      record(
        "a11y.caption-focus",
        "a11y",
        errors.length,
        "errors",
        0,
        `Stepping through visits keeps keyboard focus on the button used, then on the heading; errors: ${errors.join("; ") || "none"}.`,
        "eq",
      );
    });
    await run("a11y.day", "a11y", async () => {
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      await page.getByRole("button", { name: "Switch to the day theme" }).click();
      await settle(page);
      const state = await page.evaluate(() => ({
        page: document.documentElement.dataset.theme,
        map: (window as unknown as AtlasWindow).__atlas.map.getGlobalState().theme,
        stored: localStorage.getItem("atlas-theme"),
      }));
      await axe("day");
      await page.evaluate(() => localStorage.removeItem("atlas-theme"));
      record(
        "interaction.theme",
        "correctness",
        state.page === "light" && state.map === "light" && state.stored === "light" ? 0 : 1,
        "errors",
        0,
        `The theme toggle switched the page (${state.page}) and map global state (${state.map}) and remembered ${state.stored}.`,
        "eq",
      );
    });
    await run("interaction.tour-yields", "correctness", async () => {
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      // The tour leaves from wherever the viewer is, never by jumping away.
      const camera = () =>
        page.evaluate(() => {
          const map = (window as unknown as AtlasWindow).__atlas.map;
          return { lng: map.getCenter().lng, lat: map.getCenter().lat, zoom: map.getZoom() };
        });
      const before = await camera();
      await page.getByRole("button", { name: "Play a tour of the atlas" }).click();
      const departure = await camera();
      const continuous =
        Math.abs(departure.lng - before.lng) < 3 &&
        Math.abs(departure.lat - before.lat) < 3 &&
        Math.abs(departure.zoom - before.zoom) < 0.3;
      await page.waitForTimeout(600);
      const moving = await page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const map = (window as unknown as AtlasWindow).__atlas.map;
            const before = map.getCenter().lng + map.getZoom();
            setTimeout(() => resolve(map.getCenter().lng + map.getZoom() !== before), 200);
          }),
      );
      const box = (await page.locator(".maplibregl-canvas").boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 });
      await page.mouse.up();
      await settle(page);
      const still = await page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const map = (window as unknown as AtlasWindow).__atlas.map;
            const before = map.getCenter().lng + map.getZoom();
            setTimeout(() => resolve(map.getCenter().lng + map.getZoom() === before), 300);
          }),
      );
      const label = await page.getByRole("button", { name: /tour/i }).first().getAttribute("aria-label");
      record(
        "interaction.tour-yields",
        "correctness",
        continuous && moving && still && label === "Play a tour of the atlas" ? 0 : 1,
        "errors",
        0,
        `Tour left from the current camera (${continuous}: ${JSON.stringify(before)} → ${JSON.stringify(departure)}), moved the camera (${moving}), a drag stopped it (${still}) and the control reads Play again (${label}).`,
        "eq",
      );
    });
    await run("interaction.caption-step", "correctness", async () => {
      await page.goto(`${url}#/place/${encodeURIComponent(first)}`, { waitUntil: "load" });
      await ready(page);
      const dialog = page.getByRole("dialog", { name: "Place", exact: true });
      await dialog.waitFor({ state: "visible" });
      const before = await dialog.innerText();
      await page.getByRole("button", { name: /^Next (stop|visit)$/ }).click();
      await settle(page);
      const after = await dialog.innerText();
      const second = places
        .filter((place) => place.id !== first)
        .sort((left, right) => firstDate(left).localeCompare(firstDate(right)))[0];
      record(
        "interaction.caption-step",
        "correctness",
        after !== before && second && after.includes(second.label) ? 0 : 1,
        "errors",
        0,
        `Next from ${first} must open the following place in journey or chronology order; expected ${second?.label}, actual: ${after}`,
        "eq",
      );
      await page.keyboard.press("Escape");
    });
    await run("interaction.deep-link", "correctness", async () => {
      const deepLink = `${url}#/place/${encodeURIComponent(first)}`;
      await page.goto(deepLink, { waitUntil: "load" });
      await page.reload({ waitUntil: "load" });
      await ready(page);
      await page
        .getByRole("dialog", { name: "Place", exact: true })
        .waitFor({ state: "visible" });
      const text = await page
        .getByRole("dialog", { name: "Place", exact: true })
        .innerText();
      record(
        "interaction.deep-link",
        "correctness",
        text.includes(expectedLabel) ? 0 : 1,
        "errors",
        0,
        `Reload ${deepLink} must restore ${expectedLabel} caption; actual: ${text}`,
        "eq",
      );
      await page.keyboard.press("Escape");
    });
    await run("interaction.impossible-date", "correctness", async () => {
      // Leave the page first: a changed hash alone would not load it again.
      await page.goto("about:blank");
      await page.goto(`${url}#/place/${encodeURIComponent(first)}?through=2025-13-45`, { waitUntil: "load" });
      await ready(page);
      const caption = await page.getByRole("dialog", { name: "Place", exact: true }).innerText();
      const timeline = await page.locator("#through").getAttribute("aria-valuetext");
      record(
        "interaction.impossible-date",
        "correctness",
        caption.includes(expectedLabel) && timeline === "All visits" ? 0 : 1,
        "errors",
        0,
        `A link with a date that does not exist must open its place with every visit shown; caption: ${caption}; timeline: ${timeline}`,
        "eq",
      );
      await page.keyboard.press("Escape");
    });
    await run("interaction.timeline-link", "correctness", async () => {
      // Dates without a position of their own: the thumb rests on the last one
      // reached, and the ticks are lit as far as the thumb.
      const problems: string[] = [];
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      const count = await page.locator(".timeline-ticks i").count();
      for (const [query, wanted] of [
        ["through=2019-01-01", { text: "Through Jan 2019", thumb: 0, lit: 0 }],
        ["through=2020-12-24", { text: "Through Dec 2020", thumb: 1, lit: 2 }],
        ["through=2020-08-01&mode=only", { text: "During Aug 2020", thumb: 1, lit: 2 }],
        ["through=2099-01-01", { text: "Through Jan 2099", thumb: count - 1, lit: count }],
      ] as const) {
        await page.goto(`${url}#/?${query}`);
        await page.locator(`#through[aria-valuetext="${wanted.text}"]`).waitFor();
        const thumb = Number(await page.locator("#through").inputValue());
        const lit = await page.locator(".timeline-ticks i.lit").count();
        if (thumb !== wanted.thumb || lit !== wanted.lit)
          problems.push(`${wanted.text}: thumb ${thumb} of ${count}, ${lit} ticks lit`);
      }
      record(
        "interaction.timeline-link",
        "correctness",
        problems.length,
        "problems",
        0,
        `A link to a date between visits agrees on thumb, ticks and label; problems: ${problems.join("; ") || "none"}.`,
        "eq",
      );
    });
    await run("interaction.alias-history", "correctness", async () => {
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      await page.goto(`${url}#/place/berlin-2023`);
      await page
        .getByRole("dialog", { name: "Place", exact: true })
        .waitFor({ state: "visible" });
      await page.goBack();
      await page.waitForURL(url);
      record(
        "interaction.alias-history",
        "correctness",
        0,
        "history traps",
        0,
        "src/map/create-map.ts: repeat-visit alias restores its city caption without pushing a redirect loop; browser Back returns to the preceding globe route.",
        "eq",
      );
    });
    await run("interaction.back", "correctness", async () => {
      const problems: string[] = [];
      // Every flight arrives at once, so the camera can be read after each step.
      await page.emulateMedia({ reducedMotion: "reduce" });
      const camera = async () => {
        await settle(page);
        return page.evaluate(() => {
          const { map } = (window as unknown as AtlasWindow).__atlas;
          const { lng, lat } = map.getCenter();
          return { hash: location.hash, zoom: map.getZoom(), lng, lat };
        });
      };
      type Seen = Awaited<ReturnType<typeof camera>>;
      const expectView = (when: string, found: Seen, wanted: Seen) => {
        const same = Math.abs(found.zoom - wanted.zoom) < 0.01 &&
          Math.abs(found.lng - wanted.lng) < 0.01 && Math.abs(found.lat - wanted.lat) < 0.01;
        if (!same || found.hash !== wanted.hash)
          problems.push(`${when}: ${JSON.stringify(found)} instead of ${JSON.stringify(wanted)}`);
      };
      const back = async () => {
        await page.evaluate(() => new Promise<void>((resolve) => {
          addEventListener("hashchange", () => resolve(), { once: true });
          // An entry that is missing changes nothing; the comparison reports it.
          setTimeout(resolve, 2000);
          history.back();
        }));
        return camera();
      };
      const world = page.getByRole("button", { name: "Back to the world" });
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      const opening = await camera();
      await page.evaluate((id) => (window as unknown as AtlasWindow).__atlas.select(id), first);
      const place = await camera();
      await world.click();
      expectView("World", await camera(), opening);
      expectView("Back to the place", await back(), place);
      expectView("Back to the opening view", await back(), opening);
      await page.evaluate((id) => (window as unknown as AtlasWindow).__atlas.select(id), first);
      await camera();
      await page.getByRole("button", { name: "Close place label" }).click();
      const closed = await camera();
      if (!closed.hash.startsWith("#/view/")) problems.push(`closing left ${closed.hash || "no address"}`);
      expectView("Back to the closed place", await back(), place);
      record(
        "interaction.back",
        "correctness",
        problems.length,
        "problems",
        0,
        `Back returns to the view left by World and by closing a place, with address and camera agreeing; problems: ${problems.join("; ") || "none"}.`,
        "eq",
      );
    });
    await run("interaction.caption-clear", "correctness", async () => {
      // A phone upright and on its side, a small one on its side, and a tablet.
      // Reduced motion, so each selection arrives at once.
      await page.emulateMedia({ reducedMotion: "reduce" });
      const covered: string[] = [];
      let measured = 0;
      for (const size of [
        { width: 390, height: 664 },
        { width: 750, height: 342 },
        { width: 568, height: 320 },
        { width: 768, height: 1024 },
      ]) {
        await page.setViewportSize(size);
        await page.goto(url, { waitUntil: "load" });
        await ready(page);
        const found = await page.evaluate(async (targets) => {
          const atlas = (window as unknown as AtlasWindow).__atlas;
          const covered: string[] = [];
          for (const { id, coordinates } of targets) {
            atlas.select(id);
            // The caption must be on screen before it can cover anything.
            await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
            if (!document.querySelector(".place-caption")) covered.push(`${id} (no caption)`);
            const point = atlas.map.project(coordinates);
            const element = document.elementFromPoint(point.x, point.y);
            if (!element?.closest(".map"))
              covered.push(`${id} (${element?.className || (element?.tagName ?? "off screen")})`);
          }
          return covered;
        }, places);
        measured += places.length;
        covered.push(...found.map((place) => `${place} at ${size.width}x${size.height}`));
      }
      await page.emulateMedia({ reducedMotion: "no-preference" });
      record(
        "interaction.caption-clear",
        "correctness",
        measured ? covered.length : 1,
        "covered places",
        0,
        `A selected place stays clear of its caption and the controls; measured ${measured} selections; covered: ${covered.join(", ") || "none"}.`,
        "eq",
      );
    });
    await run("interaction.numbers-landscape", "correctness", async () => {
      const problems: string[] = [];
      for (const size of [
        { width: 750, height: 342 },
        { width: 568, height: 320 },
      ]) {
        await page.setViewportSize(size);
        await page.goto(url, { waitUntil: "load" });
        await ready(page);
        await page.getByRole("button", { name: "By the numbers", exact: true }).click();
        const panel = page.getByRole("region", { name: "By the numbers", exact: true });
        await panel.waitFor({ state: "visible" });
        const found = await panel.evaluate((element) => {
          const inView = (target: Element) => {
            const box = target.getBoundingClientRect();
            const frame = element.getBoundingClientRect();
            const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            return (
              box.top >= Math.max(0, frame.top) &&
              box.bottom <= Math.min(innerHeight, frame.bottom) &&
              top !== null && target.contains(top)
            );
          };
          const totals = [...element.querySelectorAll(".stats-totals > div")].filter(inView).length;
          element.scrollTop = element.scrollHeight;
          return { totals, close: inView(element.querySelector(".icon-button")!) };
        });
        if (found.totals !== 6) problems.push(`${found.totals} of 6 totals at ${size.width}x${size.height}`);
        if (!found.close) problems.push(`no close button after scrolling at ${size.width}x${size.height}`);
      }
      await page.setViewportSize(viewport);
      record(
        "interaction.numbers-landscape",
        "correctness",
        problems.length,
        "problems",
        0,
        `On a phone on its side the numbers show all six totals and keep their close button; problems: ${problems.join(", ") || "none"}.`,
        "eq",
      );
    });
    await run("visual.mobile", "visual", async () => {
      await page.setViewportSize({ width: 375, height: 844 });
      await page.evaluate(() => {
        const atlas = (window as unknown as AtlasWindow).__atlas;
        atlas.map.resize();
        atlas.reset();
      });
      await screenshot("mobile");
    });
    await page.setViewportSize(viewport);
    await page.evaluate(() => {
      const atlas = (window as unknown as AtlasWindow).__atlas;
      atlas.map.resize();
      atlas.reset();
    });
    await settle(page);
    await run("performance.frames", "performance", async () => {
      await page.goto(`${server!.origin}/atlas/`, { waitUntil: "load" });
      await page.waitForFunction(
        () => (window as unknown as AtlasWindow).__atlas?.firstIdleMs > 0,
      );
      const normalIdle = await page.evaluate(
        () => (window as unknown as AtlasWindow).__atlas.firstIdleMs,
      );
      record(
        "runtime.idle",
        "performance",
        normalIdle,
        "ms",
        budgets.idleMs,
        "Normal production startup: actual first MapLibre idle event relative to navigation, with country ignition enabled.",
      );
      await page.waitForFunction(() =>
        ["DE", "FR", "GB"].every(
          (id) =>
            (window as unknown as AtlasWindow).__atlas.map.getFeatureState({
              source: "countries",
              id,
            }).visibility === 1,
        ),
      );
      const rotation = await page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const map = (window as unknown as AtlasWindow).__atlas.map;
            const before = map.getCenter().lng;
            setTimeout(
              () => resolve(Math.abs(map.getCenter().lng - before)),
              500,
            );
          }),
      );
      record(
        "motion.stationary-world",
        "correctness",
        rotation,
        "degrees / 500ms",
        0,
        "The world stays stationary after ignition so map-aware browsing has stable context.",
        "eq",
      );
      await page.getByRole("button", { name: "Back to the world" }).click();
      await ready(page);
      const p95: number[] = [];
      const long: number[] = [];
      const heaps: number[] = [];
      for (let repetition = 0; repetition < 5; repetition += 1) {
        await camera(page, [5, 45], 2);
        const events = await collectTrace(cdp, async () => {
          await camera(page, [10, 51], 4.5, 900);
          await camera(page, [13.405, 52.52], 6, 900);
          await camera(page, [13.405, 52.52], 10, 900);
          await page.evaluate(
            (id) => (window as unknown as AtlasWindow).__atlas.select(id),
            first,
          );
          await settle(page);
          await page.evaluate(() =>
            (window as unknown as AtlasWindow).__atlas.reset(),
          );
          await settle(page);
        });
        const path = `${artifacts}/camera-${repetition + 1}.trace.json`;
        await writeFile(path, JSON.stringify({ traceEvents: events }));
        const durations = frameDurations(events);
        p95.push(percentile(durations, 0.95));
        long.push(durations.filter((duration) => duration > 32).length);
        const metrics = await cdp.send("Performance.getMetrics");
        const heap = metrics.metrics.find(
          (metric) => metric.name === "JSHeapUsedSize",
        );
        if (!heap)
          throw new Error("CDP omitted JSHeapUsedSize after choreography");
        heaps.push(heap.value);
      }
      const median = percentile(p95, 0.5);
      const spread = Math.max(...p95) - Math.min(...p95);
      const unstable = median === 0 ? spread > 0 : spread / median > 0.2;
      record(
        "perf.frametime.p95",
        "performance",
        median,
        "ms",
        budgets.frameP95,
        `Five fixed camera choreographies; compositor DrawFrame timestamp intervals. Per-run p95 ms=${p95.join(", ")}; max−min spread=${spread}ms; relative spread=${median ? spread / median : 0}; traces ${artifacts}/camera-[1-5].trace.json.`,
        "lte",
        { spread, unstable },
      );
      const longMedian = percentile(long, 0.5);
      record(
        "performance.long-frames",
        "performance",
        longMedian,
        "frames >32ms",
        budgets.longFrames,
        `Five choreography long-frame counts=${long.join(", ")}; reported median.`,
        "lte",
        {
          spread: Math.max(...long) - Math.min(...long),
          unstable:
            (Math.max(...long) - Math.min(...long)) / Math.max(1, longMedian) >
            0.2,
        },
      );
      const heapMedian = percentile(heaps, 0.5);
      const heapSpread = Math.max(...heaps) - Math.min(...heaps);
      record(
        "performance.heap",
        "performance",
        heapMedian,
        "bytes",
        budgets.heapBytes,
        `src/map/create-map.ts: JSHeapUsedSize after each of five choreographies: ${heaps.join(", ")}; median without forced GC.`,
        "lte",
        { spread: heapSpread, unstable: heapSpread / heapMedian > 0.2 },
      );
    });
    await run("performance.heap-final", "performance", async () => {
      const result = await cdp.send("Performance.getMetrics");
      const heap = result.metrics.find(
        (metric: { name: string; value: number }) =>
          metric.name === "JSHeapUsedSize",
      );
      if (!heap)
        throw new Error("CDP Performance.getMetrics omitted JSHeapUsedSize");
      record(
        "performance.heap-final",
        "performance",
        heap.value,
        "bytes",
        budgets.heapBytes,
        "Actual CDP JSHeapUsedSize after all five camera choreographies, without forced garbage collection.",
      );
    });
    await run("performance.fcp-warm", "performance", async () => {
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
      await page.goto(url, { waitUntil: "load" });
      await ready(page);
      await page.reload({ waitUntil: "load" });
      await ready(page);
      const warm = await page.evaluate(() => ({
        ...(window as unknown as AtlasWindow).__atlasMetrics,
        cachedResources: (
          performance.getEntriesByType(
            "resource",
          ) as PerformanceResourceTiming[]
        )
          .filter(
            (entry) => entry.transferSize === 0 && entry.decodedBodySize > 0,
          )
          .map((entry) => entry.name),
      }));
      if (warm.fcp === null)
        throw new Error(
          "No first-contentful-paint PerformanceEntry on warm reload",
        );
      record(
        "performance.warm-cache",
        "performance",
        warm.cachedResources.length,
        "cached resources",
        1,
        `ResourceTiming confirms cache use: ${warm.cachedResources.join(", ") || "none; warm-cache precondition failed"}`,
        "gte",
      );
      record(
        "performance.fcp-warm",
        "performance",
        warm.fcp,
        "ms",
        budgets.fcpWarmMs,
        "HTTP cache enabled, one priming navigation, then measured same-context reload FCP.",
      );
      record(
        "performance.cls-warm",
        "performance",
        warm.cls,
        "score",
        budgets.layoutShift,
        "Warm reload buffered layout-shift score through idle, excluding recent input.",
      );
    });
    await run("motion.reduced", "performance", async () => {
      const reducedContext = await browser!.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: "en-GB",
        timezoneId: "UTC",
        colorScheme: "dark",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      try {
        const reducedPage = await reducedContext.newPage();
        const reduced = await instrument(
          reducedContext,
          reducedPage,
          server!.origin,
        );
        await reducedPage.goto(`${server!.origin}/atlas/`, {
          waitUntil: "load",
        });
        await ready(reducedPage);
        const renders = await reducedPage.evaluate(
          () =>
            new Promise<number>((accept) => {
              const map = (window as unknown as AtlasWindow).__atlas.map;
              let count = 0;
              const render = () => {
                count += 1;
              };
              map.on("render", render);
              window.setTimeout(() => {
                map.off("render", render);
                accept(count);
              }, 2000);
            }),
        );
        record(
          "motion.reduced",
          "performance",
          renders,
          "render frames / 2000ms",
          0,
          "Real reduced-motion media context without deterministic query; MapLibre render events counted for 2000ms after settled.",
          "eq",
        );
        log.origins.push(...reduced.log.origins);
        log.errors.push(...reduced.log.errors);
      } finally {
        await reducedContext.close();
      }
    });
    await writeFile(
      `${artifacts}/browser-environment.json`,
      JSON.stringify(
        {
          chromium: browser.version(),
          viewport,
          deviceScaleFactor: 1,
          locale: "en-GB",
          timezoneId: "UTC",
          origin: server.origin,
          approve,
        },
        null,
        2,
      ),
    );
    await context.close();
  } catch (error) {
    failed("runtime.browser", "correctness", error);
  } finally {
    if (networkLog) {
      record(
        "network.origins",
        "network",
        networkLog.origins.length,
        "unexpected requests",
        0,
        `Only ${server?.origin} allowed in bundled mode; unexpected URLs: ${networkLog.origins.join(", ") || "none"}. Disallowed requests fail visibly, never silently mocked.`,
        "eq",
      );
      record(
        "runtime.browser-errors",
        "correctness",
        networkLog.errors.length,
        "errors",
        0,
        networkLog.errors.join("\n") ||
          "No console errors, page exceptions, failed requests or HTTP errors.",
        "eq",
      );
    }
    if (browser)
      await browser
        .close()
        .catch((error: unknown) =>
          failed("runtime.browser-close", "correctness", error),
        );
    if (server)
      await server
        .close()
        .catch((error: unknown) =>
          failed("runtime.server-close", "correctness", error),
        );
  }
  return checks;
}
