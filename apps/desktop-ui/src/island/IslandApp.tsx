import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatSearchDate } from '../shared/text';
import { applyAppearanceTokens, type AppearanceValue } from './appearanceApply';
import { type AppearanceMountOptions, AppearancePanel } from './AppearancePanel';
import { type SearchViewHandle, type SearchViewMountArgs, weftGlobals } from './bridge';
import { type SearchPaletteController, SearchPaletteHost } from './SearchPalette';
import { attachMotionEnhancements } from './SidebarMotionController';
import { TaskQueueBar, type TaskQueueSnapshot } from './TaskQueueBar';
import {
  type TelemetryPopoverController,
  TelemetryPopoverHost,
  type TelemetryPopoverMountArgs,
} from './TelemetryPopover';
import './island.css';

interface ErrorBoundaryState {
  readonly hasError: boolean;
}

class IslandErrorBoundary extends Component<{ readonly children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Keep desktop shell resilient if a React subtree encounters an unexpected error.
  }

  override render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

interface AppearancePortalSlot {
  readonly id: number;
  readonly target: HTMLElement;
  readonly options: AppearanceMountOptions;
}

interface TaskQueuePortalSlot {
  readonly target: HTMLElement;
  readonly snapshot: TaskQueueSnapshot;
}

export interface IslandBootstrapBridge {
  readonly registerSearch: (ctrl: SearchPaletteController) => void;
  readonly registerTelemetry: (ctrl: TelemetryPopoverController) => void;
  readonly registerAppearanceMounter: (
    mounter: (target: HTMLElement, options: AppearanceMountOptions) => void,
  ) => void;
  readonly registerTaskQueueSyncer: (
    syncer: (target: HTMLElement, snapshot: TaskQueueSnapshot) => void,
  ) => void;
}

export function IslandApp({ bridge }: { readonly bridge: IslandBootstrapBridge }) {
  const [appearanceSlots, setAppearanceSlots] = useState<readonly AppearancePortalSlot[]>([]);
  const [taskQueueSlot, setTaskQueueSlot] = useState<TaskQueuePortalSlot | null>(null);

  const onSearchReady = useCallback(
    (ctrl: SearchPaletteController) => bridge.registerSearch(ctrl),
    [bridge],
  );
  const onTelemetryReady = useCallback(
    (ctrl: TelemetryPopoverController) => bridge.registerTelemetry(ctrl),
    [bridge],
  );

  useEffect(() => {
    let nextId = 1;
    bridge.registerAppearanceMounter((target, options) => {
      target.classList.add('appearance-page');
      setAppearanceSlots((prev) => {
        const alive = prev.filter((slot) => slot.target.isConnected && slot.target !== target);
        return [...alive, { id: nextId++, target, options }];
      });
    });
    bridge.registerTaskQueueSyncer((target, snapshot) => {
      target.hidden = snapshot.items.length === 0;
      setTaskQueueSlot({ target, snapshot });
    });
  }, [bridge]);

  useEffect(() => {
    let cleanupMotion: (() => void) | null = null;
    let tries = 0;

    const tryAttach = () => {
      const g = weftGlobals();
      if (g.__WeftUiStarted && document.getElementById('session-list')) {
        cleanupMotion = attachMotionEnhancements();
        g.__MWeftReactIsland = {
          version: '2.0.1',
          active: true,
          modules: [
            'SearchPalette',
            'TelemetryPopover',
            'AppearancePanel',
            'TaskQueueBar',
            'SidebarMotionController',
            'BrandedSelects',
            'TopLayerMotion',
          ],
        };
        return true;
      }
      return false;
    };

    if (!tryAttach()) {
      const timer = setInterval(() => {
        tries += 1;
        if (tryAttach() || tries > 80) clearInterval(timer);
      }, 60);
      return () => {
        clearInterval(timer);
        cleanupMotion?.();
      };
    }

    return () => {
      cleanupMotion?.();
    };
  }, []);

  return (
    <IslandErrorBoundary>
      <SearchPaletteHost onControllerReady={onSearchReady} />
      <TelemetryPopoverHost onControllerReady={onTelemetryReady} />
      {taskQueueSlot &&
        taskQueueSlot.target.isConnected &&
        createPortal(
          <TaskQueueBar snapshot={taskQueueSlot.snapshot} />,
          taskQueueSlot.target,
          'task-queue-portal',
        )}
      {appearanceSlots
        .filter((slot) => slot.target.isConnected)
        .map((slot) =>
          createPortal(<AppearancePanel options={slot.options} />, slot.target, `appearance-${slot.id}`),
        )}
    </IslandErrorBoundary>
  );
}

export function createIslandBootstrap(): IslandBootstrapBridge {
  let searchCtrl: SearchPaletteController | null = null;
  let pendingSearchArgs: SearchViewMountArgs | null = null;
  let liveSearchHandle: SearchViewHandle | null = null;

  let telemetryCtrl: TelemetryPopoverController | null = null;
  let pendingTelemetryArgs: TelemetryPopoverMountArgs | null = null;

  let appearanceMounter: ((target: HTMLElement, options: AppearanceMountOptions) => void) | null = null;
  const pendingAppearances: Array<{ target: HTMLElement; options: AppearanceMountOptions }> = [];

  let taskQueueSyncer: ((target: HTMLElement, snapshot: TaskQueueSnapshot) => void) | null = null;
  let pendingTaskQueue: { target: HTMLElement; snapshot: TaskQueueSnapshot } | null = null;

  const proxySearchHandle: SearchViewHandle = {
    show: () => liveSearchHandle?.show(),
    hide: () => liveSearchHandle?.hide() ?? Promise.resolve(),
    render: () => liveSearchHandle?.render(),
    select: () => liveSearchHandle?.select(),
    activate: (row) => liveSearchHandle?.activate(row) ?? Promise.resolve(),
    get dialog() {
      return liveSearchHandle?.dialog ?? null;
    },
  };

  const g = globalThis as unknown as {
    WeftSearchView?: unknown;
    WeftTelemetryPopover?: unknown;
    WeftDesktopAppearanceControls?: unknown;
    WeftTaskQueueBar?: unknown;
  };

  g.WeftSearchView = {
    formatDate: formatSearchDate,
    mount(args: SearchViewMountArgs) {
      pendingSearchArgs = args;
      if (searchCtrl) liveSearchHandle = searchCtrl.bind(args);
      return proxySearchHandle;
    },
  };

  g.WeftTelemetryPopover = {
    mount(args: TelemetryPopoverMountArgs) {
      pendingTelemetryArgs = args;
      if (telemetryCtrl) telemetryCtrl.bind(args);
    },
  };

  g.WeftTaskQueueBar = {
    sync(target: HTMLElement, snapshot: TaskQueueSnapshot) {
      if (taskQueueSyncer) {
        taskQueueSyncer(target, snapshot);
      } else {
        target.hidden = snapshot.items.length === 0;
        pendingTaskQueue = { target, snapshot };
      }
    },
  };

  g.WeftDesktopAppearanceControls = {
    apply(value: AppearanceValue, theme: 'light' | 'dark') {
      applyAppearanceTokens(value, theme);
    },
    mount(target: HTMLElement, options: AppearanceMountOptions) {
      if (appearanceMounter) {
        appearanceMounter(target, options);
      } else {
        target.classList.add('appearance-page');
        pendingAppearances.push({ target, options });
      }
    },
  };

  return {
    registerSearch(ctrl) {
      searchCtrl = ctrl;
      if (pendingSearchArgs && !liveSearchHandle) {
        liveSearchHandle = ctrl.bind(pendingSearchArgs);
      }
    },
    registerTelemetry(ctrl) {
      telemetryCtrl = ctrl;
      if (pendingTelemetryArgs) ctrl.bind(pendingTelemetryArgs);
    },
    registerAppearanceMounter(mounter) {
      appearanceMounter = mounter;
      while (pendingAppearances.length > 0) {
        const item = pendingAppearances.shift();
        if (item && item.target.isConnected) mounter(item.target, item.options);
      }
    },
    registerTaskQueueSyncer(syncer) {
      taskQueueSyncer = syncer;
      if (pendingTaskQueue && pendingTaskQueue.target.isConnected) {
        syncer(pendingTaskQueue.target, pendingTaskQueue.snapshot);
        pendingTaskQueue = null;
      }
    },
  };
}
