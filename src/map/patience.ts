/**
 * Waits between attempts at something the network refused. Every wait ends
 * early when the browser is back online, when the viewer asks to try again,
 * or when the map is gone, which the caller checks for. It then answers true.
 */
export function createPatience(signal: AbortSignal) {
  const waiting = new Set<(early: boolean) => void>();
  const wake = () => {
    for (const go of [...waiting]) go(true);
  };
  addEventListener("online", wake, { signal });
  signal.addEventListener("abort", wake, { once: true });
  return {
    wake,
    pause: (ms: number) =>
      new Promise<boolean>((resolve) => {
        const go = (early: boolean) => {
          clearTimeout(timer);
          waiting.delete(go);
          resolve(early);
        };
        const timer = setTimeout(() => go(false), ms);
        waiting.add(go);
      }),
  };
}
