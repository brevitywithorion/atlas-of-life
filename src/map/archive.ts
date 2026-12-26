import { FetchSource, type RangeResponse } from "pmtiles";
const ATTEMPTS = 3;
/** PMTiles' complaint about a 200 that carries the whole archive instead of the range asked for. */
const isWholeArchive = (error: unknown) =>
  error instanceof Error && error.message.includes("HTTP Byte Serving");
/**
 * The archive, read past the browser's HTTP cache and asked again when a
 * ranged request is answered with the whole file. PMTiles keeps a failed
 * header or directory for the life of the page, so one such answer that got
 * through would leave the map without a basemap until a reload.
 */
export class ArchiveSource extends FetchSource {
  retryDelayMs: number;
  constructor(url: string, retryDelayMs = 250) {
    super(url);
    this.retryDelayMs = retryDelayMs;
    // PMTiles' own switch for Chrome on Windows, here for every browser: each
    // ranged request is then sent with `cache: "no-store"`.
    this.chromeWindowsNoCache = true;
  }
  override async getBytes(
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      const request = new AbortController();
      const cancel = () => request.abort(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        return await super.getBytes(offset, length, request.signal, etag);
      } catch (error) {
        // Stop the rejected body: it is the whole archive.
        request.abort();
        if (attempt === ATTEMPTS || signal?.aborted || !isWholeArchive(error)) throw error;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      // From here on requests use `cache: "reload"`, which also replaces the bad entry.
      this.mustReload = true;
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * attempt));
    }
  }
}
