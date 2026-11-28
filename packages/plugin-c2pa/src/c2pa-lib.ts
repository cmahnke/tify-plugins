// C2PA provenance checks for individual IIIF tiles via @contentauth/c2pa-web.
// Trust anchors are configurable by URL (PEM bundle). Changing the URL
// re-creates the c2pa instance and invalidates the tile-status cache.

// The inline entry bundles the WASM binary (base64) instead of loading it
// from a separate URL: the only option that keeps working once this package
// is installed as a dependency (a library cannot assume the host serves its
// internal asset paths). Adds ~11MB (4MB gzipped) to the bundle.
import { Context, createC2pa, Reader } from '@contentauth/c2pa-web/inline';

export const DEFAULT_TRUST_ANCHORS_URL = 'https://contentcredentials.org/trust/anchors.pem';

export type TileC2paState = 'valid' | 'invalid' | 'unsigned' | 'unknown';

export interface TileC2paStatus {
  state: TileC2paState;
  /** English-source i18n key for the detail (placeholders in `detailVars`). */
  detailKey: string;
  detailVars?: Record<string, string | number>;
  signer?: string;
  manifestLabel?: string;
}

interface C2paSingleton {
  anchorsUrl: string | null;
  certCount: number | null;
  ready: boolean;
  /** English-source i18n key (plus vars) when trust setup degraded. */
  errorKey: string | null;
  errorVars?: Record<string, string | number>;
}

// The SDK's C2pa handle carries a Worker; trust behaviour lives on a
// per-Context basis (see below), so the instance itself stays a plain
// object with a dispose() teardown.
let c2pa: { dispose(): void } | null = null;
let activeContext: Context | null = null;
const singleton: C2paSingleton = {
  anchorsUrl: null,
  certCount: null,
  ready: false,
  errorKey: null,
  errorVars: {},
};

const statusCache = new Map<string, TileC2paStatus>();

export function trustInfo(): C2paSingleton {
  return { ...singleton };
}

function countCerts(pem: string): number {
  return (pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
}

async function fetchPem(url: string, timeoutMs = 15000): Promise<string> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (!text.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error('URL did not return a PEM certificate bundle');
    }
    return text;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * (Re)configure trust for the c2pa instance. Pass a PEM-bundle URL to validate
 * against a custom trust root, or null to use the SDK defaults. On fetch
 * failure the SDK defaults are used and `trustInfo().error` explains why.
 * Engine init is bounded: if the SDK never settles (observed with blob-backed
 * WASM on WebKit), the plugin degrades to status reporting instead of hanging
 * boot.
 *
 * Since c2pa-web 0.16 the factory API was removed: `createC2pa({ settings })`
 * and `c2pa.reader.fromBlob()` no longer exist. The engine is now configured
 * per `Context` passed to `Reader.fromBlob(c2pa, format, blob, context)`, so
 * the (expensive) worker/WASM instance is created once and only the cheap
 * Context changes when the trust root changes.
 */
const INIT_TIMEOUT_MS = 15000;

async function withTimeout<T>(promise: Promise<T>): Promise<T | null> {
  let cancel: (() => void) | undefined;
  const timeout = new Promise<null>((resolve) => {
    const id = setTimeout(() => resolve(null), INIT_TIMEOUT_MS);
    cancel = () => clearTimeout(id);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    cancel?.();
  }
}

export async function configureTrust(anchorsUrl: string | null): Promise<C2paSingleton> {
  statusCache.clear();
  singleton.anchorsUrl = anchorsUrl;
  singleton.certCount = null;
  singleton.errorKey = null;
  singleton.errorVars = {};
  singleton.ready = false;

  let pem: string | null = null;
  if (anchorsUrl) {
    try {
      pem = await fetchPem(anchorsUrl);
      singleton.certCount = countCerts(pem);
    } catch (error) {
      console.debug('[tify-plugins] Could not load trust anchors:', anchorsUrl, error);
      singleton.errorKey = 'Could not load trust anchors from {url}. Using SDK defaults.';
      singleton.errorVars = { url: anchorsUrl };
      pem = null;
    }
  }

  // Context settings are camelCase in JS; the SDK snake_cases them onto the
  // wire. PEM text (not a URL) is passed through untouched, since we already
  // fetched it for the cert count — the Context would otherwise fetch again.
  const settings = pem ? { trust: { trustAnchors: pem }, cawgTrust: { trustAnchors: pem } } : {};
  activeContext = new Context(settings);

  try {
    if (!c2pa) {
      const created = await withTimeout(createC2pa());
      if (created === null) {
        // Engine init timed out: degrade below.
        throw new Error('c2pa-web initialisation timed out');
      }
      c2pa = created;
    }
    singleton.ready = true;
    return trustInfo();
  } catch (error) {
    console.debug('[tify-plugins] Could not initialise c2pa-web:', error);
  }
  singleton.errorKey = 'Could not initialise c2pa-web.';
  singleton.errorVars = {};
  return trustInfo();
}

/** Aggregate verdict for the header badge: true only if ≥1 tile is `valid`. */
export function aggregateValid(statuses: TileC2paStatus[]): boolean {
  return statuses.some((status) => status.state === 'valid');
}

async function readBlob(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { mode: 'cors', signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.blob();
}

/**
 * Read + validate C2PA data for one tile URL. Results are cached by URL
 * (cache is cleared when the trust root changes). Unsigned tiles are
 * `unsigned`, CORS/network failures are `unknown` — both expected in the wild.
 */
export async function readTileStatus(
  tileUrl: string,
  signal?: AbortSignal,
): Promise<TileC2paStatus> {
  const cached = statusCache.get(tileUrl);
  if (cached) return cached;

  const status: TileC2paStatus = { state: 'unknown', detailKey: 'not checked' };
  statusCache.set(tileUrl, status);

  try {
    const blob = await readBlob(tileUrl, signal ?? new AbortController().signal);
    // Lazy engine init covers direct readTileStatus() calls; a recorded
    // engine failure is final (no per-tile retry storms).
    if (!c2pa && !trustInfo().errorKey) {
      await configureTrust(singleton.anchorsUrl ?? DEFAULT_TRUST_ANCHORS_URL);
    }
    if (!c2pa) {
      status.state = 'unknown';
      status.detailKey = 'C2PA engine unavailable';
      return status;
    }
    const reader = await Reader.fromBlob(
      c2pa as never,
      blob.type || 'image/jpeg',
      blob,
      activeContext ?? undefined,
    );
    if (!reader) {
      // No readable manifest store: the tile is unsigned, not broken.
      status.state = 'unsigned';
      status.detailKey = 'Tile carries no C2PA manifest';
      return status;
    }
    try {
      const store = (await reader.manifestStore()) as unknown as {
        active_manifest?: string | null;
        manifests?: Record<string, unknown>;
        validation_status?: Array<{ success?: boolean | null; code?: string }>;
        [key: string]: unknown;
      };
      const activeLabel = store?.active_manifest;
      const active =
        typeof activeLabel === 'string' && store?.manifests
          ? (store.manifests[activeLabel] as
              | {
                  label?: string | null;
                  claim_generator?: string | null;
                  claim_generator_info?: Array<{ name?: string | null }> | null;
                }
              | undefined)
          : undefined;
      if (!active) {
        status.state = 'unsigned';
        status.detailKey = 'Tile carries no C2PA manifest';
        return status;
      }
      status.manifestLabel = active.label ?? undefined;
      const claimGenerator =
        active.claim_generator_info?.[0]?.name ?? active.claim_generator ?? undefined;
      if (claimGenerator) status.signer = String(claimGenerator);
      const failing = (store.validation_status ?? []).filter(
        (entry: { success?: boolean | null }) => entry.success === false,
      );
      if (failing.length > 0) {
        status.state = 'invalid';
        status.detailKey = 'Failing checks: {codes}';
        const codes = failing.map((entry: { code?: string }) => entry.code ?? '?').join(', ');
        status.detailVars = { codes };
      } else if (status.signer) {
        status.state = 'valid';
        status.detailKey = 'Signed by {signer}, checks passed';
        status.detailVars = { signer: status.signer };
      } else {
        status.state = 'valid';
        status.detailKey = 'Manifest present, checks passed';
      }
      return status;
    } finally {
      await reader.free?.();
    }
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      statusCache.delete(tileUrl);
      throw error;
    }
    const message = String(error);
    if (/fetch|CORS|NetworkError|Load failed/i.test(message)) {
      status.state = 'unknown';
      status.detailKey = 'Tile bytes unreachable (CORS or network)';
    } else if (/no (c2pa|manifest|jumbf)|not.*c2pa|parse/i.test(message)) {
      status.state = 'unsigned';
      status.detailKey = 'No readable C2PA manifest in tile';
    } else {
      // Never leak technical error text into the UI; diagnostics go to the console.
      console.debug('[tify-plugins] C2PA tile check failed:', tileUrl, error);
      status.state = 'unknown';
      status.detailKey = 'This tile could not be checked';
    }
    return status;
  }
}

export function clearTileCache(): void {
  statusCache.clear();
}
