export interface SearchTypeDef {
  readonly id: string;
  readonly label: string;
}

export interface SearchRowItem {
  readonly key: string;
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly icon: string;
  readonly snippet?: string;
  readonly at?: string;
  readonly meta?: string;
  readonly needsAttention?: boolean;
  readonly copyChatId?: string;
  readonly copyMemory?: boolean;
  readonly sessionId?: string;
  readonly kind?: string;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly paused?: boolean;
  readonly query?: string;
  readonly source?: unknown;
  readonly running?: boolean;
  readonly unread?: boolean;
}

export interface SearchGroupItem {
  readonly id: string;
  readonly title?: string;
  readonly rows: readonly SearchRowItem[];
  readonly allRows?: readonly SearchRowItem[];
  readonly total?: number;
  readonly cursor?: string | null;
  readonly busy?: boolean;
  readonly indexState?: string;
}

export interface SearchStateModel {
  open: boolean;
  query: string;
  type: string;
  loading: boolean;
  error?: string | null;
  copyNotice?: string | null;
  selected: number;
  rows: readonly SearchRowItem[];
  groups: readonly SearchGroupItem[];
}

export interface SessionTelemetryRaw {
  readonly modelName?: string;
  readonly modelIsLocal?: boolean;
  readonly tokensPerSecond?: number;
  readonly promptTokPerSec?: number;
  readonly ttftMs?: number;
  readonly lastTurnMs?: number;
  readonly draftAcceptRate?: number | null;
  readonly cacheHitRate?: number | null;
  readonly promptTokens?: number;
  readonly cacheReadTokens?: number;
  readonly completionTokens?: number;
  readonly reasoningTokens?: number;
  readonly contextUsage?: {
    readonly usedTokens?: number;
    readonly contextWindow?: number;
  };
}

export interface WeftCoreRuntime {
  readonly state: {
    readonly identityGeneration?: number;
    readonly ownerId?: string;
    readonly selectedSessionId?: string;
    readonly newConversation?: boolean;
    readonly account?: { readonly timeZone?: string };
    readonly chatWindow?: { readonly telemetry?: SessionTelemetryRaw };
    readonly sessionTelemetry?: Record<string, SessionTelemetryRaw | undefined>;
  };
  readonly search: SearchStateModel;
  readonly inLogicalTimeline?: () => boolean;
  readonly closeSearch: () => Promise<void> | void;
  readonly querySearch: (q: string) => void;
  readonly typeSearch: (t: string) => Promise<void> | void;
  readonly readSearch: () => Promise<void> | void;
  readonly moreSearch: (groupId: string) => Promise<void> | void;
  readonly navigateSearch: (key: string) => void;
  readonly rememberSearch: (row: SearchRowItem) => void;
  readonly openPulledChat: (id: string) => Promise<void>;
  readonly openMemory: () => Promise<void>;
  readonly failureMessage?: (err: unknown) => string;
}

export interface SessionStatusBadge {
  readonly rank: number;
  readonly kind: string;
  readonly label: string;
}

export interface WeftUiCoreGlobal {
  readonly searchTypes: readonly SearchTypeDef[];
  readonly sessionStatus: (row: unknown) => SessionStatusBadge;
  readonly compactTokens?: (n: number) => string;
}

export interface WeftIconsGlobal {
  readonly create: (name: string, size?: number) => SVGElement;
}

export interface WeftShortcutsGlobal {
  readonly dispatch: (
    event: KeyboardEvent,
    handlers: Record<string, (e: KeyboardEvent, row: { readonly key: string }) => unknown>,
  ) => void;
}

export interface WeftPopoverGlobal {
  readonly position?: (popup: HTMLElement, anchor: HTMLElement, opts?: Record<string, unknown>) => void;
}

export interface WeftReplyMotionGlobal {
  readonly reduced?: boolean;
  readonly paused?: boolean;
}

export interface SearchViewMountArgs {
  readonly core: WeftCoreRuntime;
  readonly open: (row: SearchRowItem) => Promise<unknown> | unknown;
  readonly menu?: (row: SearchRowItem, trigger: HTMLElement) => void;
  readonly notice: (msg: string) => void;
  readonly mobile?: boolean;
}

export interface SearchViewHandle {
  readonly show: () => void;
  readonly hide: () => Promise<void>;
  readonly render: () => void;
  readonly select: () => void;
  readonly activate: (row: SearchRowItem) => Promise<void>;
  readonly dialog: HTMLDialogElement | null;
}

export interface WeftWindowGlobals {
  WeftUiCore?: WeftUiCoreGlobal;
  WeftIcons?: WeftIconsGlobal;
  WeftShortcuts?: WeftShortcutsGlobal;
  WeftPopover?: WeftPopoverGlobal;
  WeftReplyMotion?: WeftReplyMotionGlobal;
  WeftSearchView?: {
    formatDate: (text: string, timeZone?: string, now?: Date) => string;
    mount: (args: SearchViewMountArgs) => SearchViewHandle;
  };
  __WeftUiStarted?: boolean;
  __MWeftReactIsland?: {
    readonly version: string;
    readonly active: boolean;
    readonly modules: readonly string[];
  };
}

export function weftGlobals(): WeftWindowGlobals {
  return globalThis as unknown as WeftWindowGlobals;
}

let cachedSupportsDisplayTransition: boolean | undefined;

export function canTransitionDisplay(): boolean {
  if (cachedSupportsDisplayTransition !== undefined) return cachedSupportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  cachedSupportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return cachedSupportsDisplayTransition;
}

export function supportsTopLayerExit(): boolean {
  return Boolean(window.CSS?.supports?.('overlay', 'auto')) && canTransitionDisplay();
}

export function prefersReducedMotion(): boolean {
  const g = weftGlobals();
  if (g.WeftReplyMotion?.reduced || g.WeftReplyMotion?.paused) return true;
  if (document.documentElement.hasAttribute('data-reduced-motion')) return true;
  return (
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) &&
    !document.documentElement.hasAttribute('data-motion-full')
  );
}
