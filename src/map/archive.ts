import { FetchSource, type RangeResponse } from "pmtiles";
const ATTEMPTS = 3;
/** PMTiles' complaint about a 200 that carries the whole archive instead of the range asked for. */
const isWholeArchive = (error: unknown) =>
  error instanceof Error && error.message.includes("HTTP Byte Serving");
/** A request that got no answer, or one the host may give differently in a moment. */
const isPassing = (error: unknown) =>
  error instanceof TypeError ||
  (error instanceof Error && /^Bad response code: (429|5)/.test(error.message));
/**
 * The archive, read past the browser's HTTP cache and asked again when a
 * ranged request is answered with the whole file. WebKit loses the Range
 * header when a request the service worker left alone is redirected, as the
 * archive's host does, so a repeat goes straight to the address behind the
 * redirect. PMTiles keeps a failed header or directory for the life of the
 * page, so one such answer that got through would leave the map without a
 * basemap until a reload. A request the network dropped is repeated too.
 */
export class ArchiveSource extends FetchSource {
  /** The published address; `url` moves to the one behind its redirect after a failure. */
  readonly address: string;
  retryDelayMs: number;
  private locating: Promise<void> | undefined;
  constructor(address: string, retryDelayMs = 250) {
    super(address);
    this.address = address;
    this.retryDelayMs = retryDelayMs;
    // PMTiles' own switch for Chrome on Windows, here for every browser: each
    // ranged request is then sent with `cache: "no-store"`.
    this.chromeWindowsNoCache = true;
  }
  /** PMTiles files the archive under this key, so it must not follow `url`. */
  override getKey() {
    return this.address;
  }
  /** Finds the address behind the redirect; requests that fail together share the answer. */
  private locate(): Promise<void> {
    this.locating ??= fetch(this.address, { method: "HEAD", cache: "no-store" })
      .then((response) => {
        if (response.ok && response.url) this.url = response.url;
      })
      .catch(() => {
        // The repeat then asks the address it already had.
      })
      .finally(() => {
        this.locating = undefined;
      });
    return this.locating;
  }
  override async getBytes(
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      const asked = this.url;
      const request = new AbortController();
      const cancel = () => request.abort(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        return await super.getBytes(offset, length, request.signal, etag);
      } catch (error) {
        // Stop the rejected body: it is the whole archive.
        request.abort();
        // A signed address behind a redirect expires; it is then looked up again.
        const expired =
          asked !== this.address && error instanceof Error && error.message.startsWith("Bad response code: 4");
        const misread = isWholeArchive(error) || expired;
        if (attempt === ATTEMPTS || signal?.aborted || !(misread || isPassing(error))) throw error;
        if (misread) {
          // From here on requests use `cache: "reload"`, which also replaces a bad entry.
          this.mustReload = true;
          if (this.url === asked) await this.locate();
        }
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      // Only a repeat of the very same request gains from a pause.
      if (this.url === asked)
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * attempt));
    }
  }
}
