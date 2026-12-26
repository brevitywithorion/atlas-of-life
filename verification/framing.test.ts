import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { frameClearOf, type Box, type Insets } from "../src/map/framing.ts";
const phone: Insets = { top: 125, right: 40, bottom: 190, left: 40 };
const wide: Insets = { top: 110, right: 40, bottom: 100, left: 40 };
const centre = (frame: Insets, size: { width: number; height: number }) => ({
  x: (frame.left + size.width - frame.right) / 2,
  y: (frame.top + size.height - frame.bottom) / 2,
});
const outside = (point: { x: number; y: number }, box: Box) =>
  point.x < box.left || point.x > box.right || point.y < box.top || point.y > box.bottom;
describe("framing a place clear of its caption", () => {
  it("keeps the usual frame without a caption or when the caption is out of the way", () => {
    const size = { width: 1440, height: 900 };
    expect(frameClearOf(wide, size)).toBe(wide);
    expect(frameClearOf(wide, size, { left: 1052, top: 458, right: 1412, bottom: 790 })).toBe(wide);
  });
  it("moves the place above a caption that fills a phone's width", () => {
    const size = { width: 390, height: 664 };
    const caption = { left: 16, top: 186, right: 374, bottom: 514 };
    const { x, y } = centre(frameClearOf(phone, size, caption), size);
    expect(x).toBe(195);
    expect(y).toBeGreaterThan(72);
    expect(y).toBeLessThan(caption.top - 32);
  });
  it("moves the place beside the caption on a phone turned sideways", () => {
    const size = { width: 750, height: 342 };
    const caption = { left: 362, top: 70, right: 722, bottom: 232 };
    const { x, y } = centre(frameClearOf(wide, size, caption), size);
    expect(x).toBeLessThan(caption.left - 60);
    expect(y).toBe(176);
  });
  it("never leaves a place under a caption the stylesheet can produce", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 320, max: 1920 }),
        // Under 340 px upright, the stylesheet leaves a caption no height at all.
        fc.integer({ min: 340, max: 1200 }),
        fc.integer({ min: 120, max: 900 }),
        (width, height, content) => {
          // The caption's geometry in app.css, upright, turned, short and wide.
          const narrow = width <= 700;
          const turned = narrow && width > height;
          const limit = height - (turned ? 166 : narrow ? 330 : height <= 550 ? 180 : 240);
          const tall = Math.min(content, limit);
          const bottom = height - (turned ? 94 : narrow ? 150 : 110);
          const caption = turned
            ? { left: width / 2 - 16, right: width - 16, top: bottom - tall, bottom }
            : narrow
            ? { left: 16, right: width - 16, top: bottom - tall, bottom }
            : { left: width - 28 - Math.min(360, width - 56), right: width - 28, top: bottom - tall, bottom };
          const size = { width, height };
          return outside(centre(frameClearOf(narrow && !turned ? phone : wide, size, caption), size), caption);
        },
      ),
      { numRuns: 1000 },
    );
  });
});
