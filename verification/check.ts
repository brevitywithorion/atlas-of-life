import type { Check } from "./types.ts";
/** One measured gate: the metric against its threshold. */
export function measure(
  id: string,
  category: Check["category"],
  metric: number,
  threshold: number,
  message: string,
  unit = "count",
  comparator: Check["comparator"] = "lte",
): Check {
  return {
    id,
    category,
    metric,
    threshold,
    message,
    unit,
    comparator,
    status: (
      comparator === "lte"
        ? metric <= threshold
        : comparator === "gte"
          ? metric >= threshold
          : metric === threshold
    )
      ? "pass"
      : "fail",
  };
}
