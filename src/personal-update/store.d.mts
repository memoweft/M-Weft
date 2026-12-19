export function createResilientUpdateFetcher(
  netMod?: { fetch?: (input: string, init?: RequestInit) => Promise<Response> } | null,
  fallbackFetch?: typeof fetch,
): typeof fetch;
export function downloadBytes(
  url: string,
  size: number,
  fetcher?: typeof fetch,
  channelManifest?: boolean,
  options?: { retries?: number; retryDelayMs?: number },
): Promise<Buffer>;
export function updateSource(url: string): URL;
export function atomicJson(file: string, data: unknown): Promise<void>;
export class UpdateStore {
  constructor(options: Record<string, unknown>);
  init(): Promise<this>;
  check(manifestUrl: string): Promise<Record<string, unknown>>;
}
