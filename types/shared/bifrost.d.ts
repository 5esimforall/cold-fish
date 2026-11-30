// Generated from bifrost/types/bifrost.d.ts. Edit the source, then run pnpm run sync:shared.
export interface LruCacheOptions {
  maxEntries: number;
  maxBytes: number;
  idleTtlMs: number;
  now?: () => number;
}

export interface LruCacheStats {
  entries: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
  idleTtlMs: number;
  hits: number;
  misses: number;
  evictions: number;
  expired: number;
  rejectedOversize: number;
}

export interface LruShardCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T, bytes: number): boolean;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  prune(): number;
  getStats(): LruCacheStats;
}

export interface QuickInsertSearchLibLike {
  index?: {
    everything?: unknown[];
    getSize?: () => number;
  };
  addItem?: (item: unknown) => void;
  removeItem?: (uuid: string) => void;
  replaceItem?: (item: unknown) => void;
  search?: (text: string, filter?: ((result: unknown) => boolean) | null, max?: number) => unknown[];
}

export interface QuickInsertApiLike {
  hasIndex?: boolean;
  searchLib?: QuickInsertSearchLibLike;
}

export interface VirtualSearchItemSpec {
  id: string;
  uuid: string;
  name: string;
  originalName?: string | null;
  documentType: string;
  subType?: string;
  img?: string;
  collection: string;
  packName: string;
  packLabel: string;
  system?: Record<string, unknown>;
  flags?: Record<string, unknown>;
  _stats?: Record<string, unknown>;
  revisionKey?: string;
  extraProps?: Record<string, unknown>;
  getDragData: () => Record<string, unknown>;
  getIcon: () => string;
  getJournalLink: () => string;
  getScript: () => string;
  getTagline: () => string;
  getTooltip: () => string;
  show: () => Promise<unknown>;
  get: () => Promise<unknown>;
}

export interface QuickInsertBridgeOptions {
  markerProp: string;
  getQuickInsert?: () => QuickInsertApiLike | undefined;
  isForeignItem?: (item: Record<string, unknown>) => boolean;
}

export interface QuickInsertBridge {
  syncSpecs(specs: readonly VirtualSearchItemSpec[], qiOverride?: QuickInsertApiLike): number;
  reapply(qiOverride?: QuickInsertApiLike): number;
  clear(qiOverride?: QuickInsertApiLike): number;
  getInjectedCount(): number;
  hasPreparedSpecs(): boolean;
}

export interface TruesightPublicationInputLike {
  id: string;
  family?: string;
  familyLabel?: string;
  label: string;
  title: string;
  category?: string;
  aliases?: readonly string[];
  rules?: string;
  strictRules?: boolean;
  year?: number;
  familyAliases?: readonly string[];
  externalCodes?: readonly string[];
}

export interface TruesightCatalogApiLike {
  registerPackProvider?: (providerId: string, packs: Map<string, VirtualPackLike>) => unknown;
  unregisterPackProvider?: (providerId: string) => unknown;
  registerPublications?: (providerId: string, publications: TruesightPublicationInputLike[]) => unknown;
  unregisterPublications?: (providerId: string) => unknown;
}

export type VirtualPackDelivery = "cold" | "fallback";

export interface VirtualPackSpec {
  collection: string;
  documentName: string;
  title: string;
  isVisible: () => boolean;
  delivery?: VirtualPackDelivery;
  metadata: {
    id: string;
    name: string;
    label: string;
    type: string;
    packageType?: string;
    packageName?: string;
    flags?: Record<string, unknown> & {
      truesight?: {
        delivery?: VirtualPackDelivery;
      };
    };
  };
  index: Map<string, Record<string, unknown>>;
  getDocument?: (docId: string) => Promise<unknown>;
}

export interface VirtualPackLike {
  collection: string;
  readonly visible: boolean;
  documentName: string;
  title: string;
  metadata: VirtualPackSpec["metadata"];
  index: Map<string, Record<string, unknown>>;
  getIndex: () => Promise<Map<string, Record<string, unknown>>>;
  getDocument: (docId: string) => Promise<unknown>;
}

export interface TruesightPackBridgeOptions {
  providerId: string;
  getTruesightCatalog?: () => TruesightCatalogApiLike | undefined;
}

export interface TruesightSyncResult {
  registered: boolean;
  publicationCount: number;
}

export interface TruesightPackBridge {
  sync(options: {
    enabled: boolean;
    packs: readonly VirtualPackSpec[];
    publications?: readonly TruesightPublicationInputLike[];
  }): TruesightSyncResult;
  clear(): void;
}

export interface DropTargetClassLike {
  documentName?: string;
  implementation?: DropTargetClassLike;
  fromDropData?: (
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
}

export interface DropInterceptorContext<TMatch> {
  data: Record<string, unknown>;
  options: Record<string, unknown> | undefined;
  docType: string;
  matched: TMatch;
  DocumentClass: DropTargetClassLike;
  originalFromDropData: NonNullable<DropTargetClassLike["fromDropData"]>;
}

export interface DropInterceptorOptions<TMatch> {
  symbolKey: string;
  documentTypes: Iterable<string>;
  getTargets?: (docType: string) => DropTargetClassLike[];
  match: (
    data: Record<string, unknown>,
    docType: string,
    DocumentClass: DropTargetClassLike,
  ) => TMatch | null | undefined | false;
  handle: (context: DropInterceptorContext<TMatch>) => Promise<unknown>;
}
