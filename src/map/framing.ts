/** Space kept free on each side of the map, in CSS pixels. */
export type Insets = { top: number; right: number; bottom: number; left: number };
export type Box = { left: number; top: number; right: number; bottom: number };
/** Room a pin and its label need around the pin's centre. */
const reach = { x: 60, y: 32 };
/** Below the title and the first row of controls, which stay visible over a place. */
const controlsRow = 72;
/**
 * The frame in which a place stays clear of its caption. The usual frame
 * stands when the caption leaves its centre free; otherwise the place moves
 * above or beside the caption, whichever leaves more room.
 */
export function frameClearOf(frame: Insets, size: { width: number; height: number }, caption?: Box): Insets {
  if (!caption) return frame;
  const x = (frame.left + size.width - frame.right) / 2;
  const y = (frame.top + size.height - frame.bottom) / 2;
  if (
    x + reach.x <= caption.left || x - reach.x >= caption.right ||
    y + reach.y <= caption.top || y - reach.y >= caption.bottom
  )
    return frame;
  const above = caption.top - controlsRow;
  const beside = caption.left - frame.left;
  return above >= beside
    ? { ...frame, top: controlsRow, bottom: size.height - caption.top }
    : { ...frame, right: size.width - caption.left };
}
