import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { extractExamEntryFromLocation } from '../utils/urlHelper';

/**
 * Shape stored inside window.history.state for HQTest SPA navigation.
 */
export interface HqHistoryState {
  __hqNav: true;
  seq: number;
  tab?: string;
  modalOpen?: boolean;
  modalId?: string;
  modalToken?: string;
}

export interface NavigationConfirmRequest {
  message: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export interface NavigateTabOptions {
  /** Use history.replaceState instead of pushState (e.g., initial role redirect) */
  replace?: boolean;
  /** Skip unsaved-changes guard (e.g., right after saving successfully) */
  skipGuard?: boolean;
  /** Keep current URL untouched (e.g., direct exam link /ABC123 or ?examCode=...) */
  preserveUrl?: boolean;
  /** Force state sync even if tab matches currentTab */
  force?: boolean;
}

export interface UseTabWithHistoryOptions {
  /** Fallback tab when URL has no ?tab= parameter or value is invalid */
  defaultTab: string;
  /** Optional allow-list / validator for tabs read from URL ?tab=... */
  validateTab?: (candidate: string) => boolean;
  /** Tabs that own specialized URLs (e.g. /ABC123 or ?examCode=...) and should not rewrite URL to ?tab=... */
  preserveUrlTabs?: string[];
  /** Query parameter name (default: 'tab') */
  paramName?: string;
}

export interface UseModalBackOptions {
  /** Whether the modal / drawer / popup is currently visible */
  isOpen: boolean;
  /** Unique identifier for debugging & history state (e.g. 'quick-edit-answers') */
  modalId: string;
  /** Callback to close the modal when user presses browser Back */
  onClose: () => void;
  /** If true, pressing browser Back intercepts dismissal and asks confirmation */
  hasUnsavedChanges?: boolean;
  /** Custom warning text when hasUnsavedChanges is true */
  unsavedMessage?: string;
  /** Optional custom handler when Back is blocked by unsaved changes (e.g. show modal's own discard prompt) */
  onBackBlocked?: () => void;
}

const DEFAULT_UNSAVED_MESSAGE =
  'Bạn có thay đổi chưa lưu, bạn có chắc chắn muốn quay lại không?';

interface ModalStackEntry {
  token: string;
  modalId: string;
  stateSnapshot: HqHistoryState;
  urlSnapshot: string;
  getHasUnsavedChanges: () => boolean;
  getGuardMessage: () => string;
  onClose: () => void;
  getOnBackBlocked: () => (() => void) | undefined;
}

interface GuardEntry {
  id: string;
  getIsDirty: () => boolean;
  getMessage: () => string;
}

type ConfirmPromptListener = (prompt: NavigationConfirmRequest | null) => void;
type TabPopListener = (nextTab: string, state: HqHistoryState | null) => void;

function isHqHistoryState(value: unknown): value is HqHistoryState {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>).__hqNav === true
  );
}

function readTabFromUrl(paramName = 'tab'): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const val = params.get(paramName)?.trim();
    if (val) return val;

    // Secondary fallback: hash format #tab=xyz
    const hash = window.location.hash || '';
    const hashMatch = hash.match(new RegExp(`(?:^#|[?&])${paramName}=([^&#]+)`));
    if (hashMatch && hashMatch[1]) {
      return decodeURIComponent(hashMatch[1]).trim();
    }
    return null;
  } catch {
    return null;
  }
}

function buildTabUrl(tab: string, paramName = 'tab'): string {
  if (typeof window === 'undefined') return `/?${paramName}=${encodeURIComponent(tab)}`;
  try {
    const url = new URL(window.location.href);
    // Reset direct exam code params/paths when navigating to a normal workspace tab
    url.pathname = '/';
    url.searchParams.delete('examCode');
    url.searchParams.delete('c');
    url.searchParams.delete('exam');
    url.searchParams.delete('code');
    url.searchParams.set(paramName, tab);
    url.hash = '';
    return `${url.pathname}${url.search}`;
  } catch {
    return `/?${paramName}=${encodeURIComponent(tab)}`;
  }
}

function safePushState(state: HqHistoryState, url: string) {
  if (typeof window === 'undefined') return;
  try {
    window.history.pushState(state, '', url);
  } catch {
    // Ignore restricted history environments (e.g. sandboxed iframes)
  }
}

function safeReplaceState(state: HqHistoryState, url: string) {
  if (typeof window === 'undefined') return;
  try {
    window.history.replaceState(state, '', url);
  } catch {
    // Ignore restricted history environments
  }
}

/**
 * Centralized singleton coordinator ensuring zero race conditions between
 * tab history, nested modals/drawers (LIFO stack), and unsaved-change guards.
 */
class NavigationHistoryCoordinator {
  private initialized = false;
  private seqCounter = 1;
  private modalTokenCounter = 0;

  private currentTab = 'dashboard';
  private currentTabSnapshot: HqHistoryState = {
    __hqNav: true,
    seq: 1,
    tab: 'dashboard',
  };
  private currentTabUrl = '/';
  private paramName = 'tab';
  private defaultTab = 'dashboard';
  private validateTab?: (candidate: string) => boolean;
  private preserveUrlTabs = new Set<string>(['exam_landing', 'take_exam']);

  private tabPopListener: TabPopListener | null = null;
  private modalStack: ModalStackEntry[] = [];
  private closedByPopstateTokens = new Set<string>();
  private guards = new Map<string, GuardEntry>();

  private ignoringPopstateCount = 0;
  private bypassGuardOnce = false;

  private activeConfirmPrompt: NavigationConfirmRequest | null = null;
  private confirmListeners = new Set<ConfirmPromptListener>();

  ensureListening() {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;

    const existingState = window.history.state;
    if (isHqHistoryState(existingState) && typeof existingState.seq === 'number') {
      this.seqCounter = Math.max(this.seqCounter, existingState.seq);
    }

    window.addEventListener('popstate', this.handlePopState);
  }

  configureTabController(config: {
    initialTab: string;
    defaultTab: string;
    paramName: string;
    validateTab?: (candidate: string) => boolean;
    preserveUrlTabs?: string[];
    onPopTab: TabPopListener;
  }) {
    this.ensureListening();
    this.defaultTab = config.defaultTab;
    this.paramName = config.paramName;
    this.validateTab = config.validateTab;
    this.preserveUrlTabs = new Set(config.preserveUrlTabs || ['exam_landing', 'take_exam']);
    this.tabPopListener = config.onPopTab;
    this.currentTab = config.initialTab;

    if (typeof window !== 'undefined') {
      const hasDirectExam = Boolean(extractExamEntryFromLocation(window.location));
      const nextUrl =
        hasDirectExam || this.preserveUrlTabs.has(config.initialTab)
          ? `${window.location.pathname}${window.location.search}${window.location.hash}`
          : buildTabUrl(config.initialTab, this.paramName);

      const snapshot: HqHistoryState = {
        __hqNav: true,
        seq: this.seqCounter,
        tab: config.initialTab,
      };
      this.currentTabSnapshot = snapshot;
      this.currentTabUrl = nextUrl;

      // Tag the initial history entry cleanly without adding a redundant entry
      safeReplaceState(snapshot, nextUrl);
    }
  }

  updateTabConfig(config: {
    defaultTab: string;
    validateTab?: (candidate: string) => boolean;
    preserveUrlTabs?: string[];
    onPopTab: TabPopListener;
  }) {
    this.defaultTab = config.defaultTab;
    this.validateTab = config.validateTab;
    this.preserveUrlTabs = new Set(config.preserveUrlTabs || ['exam_landing', 'take_exam']);
    this.tabPopListener = config.onPopTab;
  }

  unregisterTabController(listener: TabPopListener) {
    if (this.tabPopListener === listener) {
      this.tabPopListener = null;
    }
  }

  subscribeConfirmPrompt(listener: ConfirmPromptListener): () => void {
    this.confirmListeners.add(listener);
    listener(this.activeConfirmPrompt);
    return () => {
      this.confirmListeners.delete(listener);
    };
  }

  private setConfirmPrompt(prompt: NavigationConfirmRequest | null) {
    this.activeConfirmPrompt = prompt;
    this.confirmListeners.forEach((fn) => fn(prompt));
  }

  private findActiveDirtyGuard(): GuardEntry | null {
    for (const guard of this.guards.values()) {
      if (guard.getIsDirty()) {
        return guard;
      }
    }
    return null;
  }

  registerGuard(entry: GuardEntry): () => void {
    this.guards.set(entry.id, entry);
    return () => {
      this.guards.delete(entry.id);
    };
  }

  /**
   * Pushes a history entry when a modal/drawer opens.
   */
  openModal(params: {
    modalId: string;
    getHasUnsavedChanges: () => boolean;
    getGuardMessage: () => string;
    onClose: () => void;
    getOnBackBlocked: () => (() => void) | undefined;
  }): string {
    this.ensureListening();
    const token = `hqm_${++this.modalTokenCounter}_${params.modalId}`;
    const urlSnapshot =
      typeof window !== 'undefined'
        ? `${window.location.pathname}${window.location.search}${window.location.hash}`
        : this.currentTabUrl;

    const stateSnapshot: HqHistoryState = {
      __hqNav: true,
      seq: ++this.seqCounter,
      tab: this.currentTab,
      modalOpen: true,
      modalId: params.modalId,
      modalToken: token,
    };

    safePushState(stateSnapshot, urlSnapshot);

    this.modalStack.push({
      token,
      modalId: params.modalId,
      stateSnapshot,
      urlSnapshot,
      getHasUnsavedChanges: params.getHasUnsavedChanges,
      getGuardMessage: params.getGuardMessage,
      onClose: params.onClose,
      getOnBackBlocked: params.getOnBackBlocked,
    });

    return token;
  }

  /**
   * Cleans up history when a modal closes via UI button (X / backdrop / Escape / Save).
   * If the modal was already closed by browser Back (`popstate`), skips `history.back()`.
   */
  closeModalCleanup(token: string) {
    const idx = this.modalStack.findIndex((m) => m.token === token);
    if (idx !== -1) {
      this.modalStack.splice(idx, 1);
    }

    if (this.closedByPopstateTokens.has(token)) {
      this.closedByPopstateTokens.delete(token);
      return;
    }

    // Closed via UI button -> pop the synthetic modal history entry so no orphan step remains
    if (typeof window !== 'undefined') {
      const currentState = window.history.state;
      if (isHqHistoryState(currentState) && currentState.modalToken === token) {
        this.ignoringPopstateCount += 1;
        window.history.back();
      }
    }
  }

  /**
   * Navigates to a target tab with optional unsaved-changes guard and History API sync.
   */
  navigateTab(
    nextTab: string,
    applyReactTab: (tab: string) => void,
    options: NavigateTabOptions = {}
  ) {
    this.ensureListening();

    if (!options.force && nextTab === this.currentTab && this.modalStack.length === 0) {
      return;
    }

    if (!options.skipGuard && nextTab !== this.currentTab) {
      const dirtyGuard = this.findActiveDirtyGuard();
      if (dirtyGuard) {
        this.setConfirmPrompt({
          message: dirtyGuard.getMessage(),
          onConfirm: () => {
            this.setConfirmPrompt(null);
            this.navigateTab(nextTab, applyReactTab, { ...options, skipGuard: true });
          },
          onCancel: () => {
            this.setConfirmPrompt(null);
          },
        });
        return;
      }
    }

    const shouldPreserveUrl =
      options.preserveUrl || this.preserveUrlTabs.has(nextTab);

    const nextUrl =
      typeof window !== 'undefined'
        ? shouldPreserveUrl
          ? `${window.location.pathname}${window.location.search}${window.location.hash}`
          : buildTabUrl(nextTab, this.paramName)
        : buildTabUrl(nextTab, this.paramName);

    const nextState: HqHistoryState = {
      __hqNav: true,
      seq: ++this.seqCounter,
      tab: nextTab,
    };

    const currentHistoryState =
      typeof window !== 'undefined' ? window.history.state : null;
    const isReplacingModalEntry =
      isHqHistoryState(currentHistoryState) && Boolean(currentHistoryState.modalOpen);

    if (options.replace || isReplacingModalEntry) {
      safeReplaceState(nextState, nextUrl);
    } else {
      safePushState(nextState, nextUrl);
    }

    this.currentTab = nextTab;
    this.currentTabSnapshot = nextState;
    this.currentTabUrl = nextUrl;
    applyReactTab(nextTab);
  }

  /**
   * Navigates back in browser history if an internal entry exists, otherwise falls back to a tab.
   */
  navigateBackOrTab(
    fallbackTab: string,
    applyReactTab: (tab: string) => void
  ) {
    if (
      typeof window !== 'undefined' &&
      isHqHistoryState(window.history.state) &&
      window.history.state.seq > 1
    ) {
      window.history.back();
      return;
    }
    this.navigateTab(fallbackTab, applyReactTab);
  }

  private handlePopState = (event: PopStateEvent) => {
    // 1. Ignore synthetic popstate triggered when closing a modal via X / Escape / Save
    if (this.ignoringPopstateCount > 0) {
      this.ignoringPopstateCount -= 1;
      return;
    }

    const incomingState = isHqHistoryState(event.state) ? event.state : null;

    // 2. Priority #1: Intercept Back if a Modal / Drawer / Popup is currently open (LIFO)
    if (this.modalStack.length > 0) {
      const topModal = this.modalStack[this.modalStack.length - 1];
      if (!incomingState || incomingState.modalToken !== topModal.token) {
        if (!this.bypassGuardOnce && topModal.getHasUnsavedChanges()) {
          // Restore modal history entry immediately so user stays in modal
          safePushState(topModal.stateSnapshot, topModal.urlSnapshot);

          const customBlockedHandler = topModal.getOnBackBlocked();
          if (customBlockedHandler) {
            customBlockedHandler();
          } else {
            this.setConfirmPrompt({
              message: topModal.getGuardMessage(),
              onConfirm: () => {
                this.setConfirmPrompt(null);
                // Dismiss modal & remove restored modal history entry cleanly
                const stillIdx = this.modalStack.findIndex(
                  (m) => m.token === topModal.token
                );
                if (stillIdx !== -1) {
                  this.modalStack.splice(stillIdx, 1);
                }
                this.closedByPopstateTokens.add(topModal.token);
                if (
                  typeof window !== 'undefined' &&
                  isHqHistoryState(window.history.state) &&
                  window.history.state.modalToken === topModal.token
                ) {
                  this.ignoringPopstateCount += 1;
                  window.history.back();
                }
                topModal.onClose();
              },
              onCancel: () => {
                this.setConfirmPrompt(null);
              },
            });
          }
          return;
        }

        // Clean dismissal of top modal without changing activeTab
        this.bypassGuardOnce = false;
        this.modalStack.pop();
        this.closedByPopstateTokens.add(topModal.token);
        topModal.onClose();
        return;
      }
    }

    // 3. If URL switched to a direct exam link (/{6_char} or ?examCode=), let App's exam router handle it
    if (typeof window !== 'undefined' && extractExamEntryFromLocation(window.location)) {
      return;
    }

    // 4. Priority #2: Synchronize activeTab from event.state or URL query param
    const rawCandidate = incomingState?.tab || readTabFromUrl(this.paramName) || this.defaultTab;
    const resolvedTab =
      this.validateTab && !this.validateTab(rawCandidate)
        ? this.defaultTab
        : rawCandidate;

    // Check unsaved changes guard on current tab before leaving
    if (!this.bypassGuardOnce && resolvedTab !== this.currentTab) {
      const dirtyGuard = this.findActiveDirtyGuard();
      if (dirtyGuard) {
        // Restore current tab entry immediately so browser stays on the dirty page
        safePushState(this.currentTabSnapshot, this.currentTabUrl);
        this.setConfirmPrompt({
          message: dirtyGuard.getMessage(),
          onConfirm: () => {
            this.setConfirmPrompt(null);
            this.bypassGuardOnce = true;
            window.history.back();
          },
          onCancel: () => {
            this.setConfirmPrompt(null);
          },
        });
        return;
      }
    }

    this.bypassGuardOnce = false;
    this.currentTab = resolvedTab;
    if (incomingState) {
      this.currentTabSnapshot = incomingState;
    } else {
      this.currentTabSnapshot = {
        __hqNav: true,
        seq: this.seqCounter,
        tab: resolvedTab,
      };
    }
    if (typeof window !== 'undefined') {
      this.currentTabUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    }

    this.tabPopListener?.(resolvedTab, incomingState);
  };
}

const navigationCoordinator = new NavigationHistoryCoordinator();

/**
 * Two-way synchronizes React tab state with browser URL (`?tab=...`) and Web History API.
 * - Switching tabs calls `window.history.pushState` (or `replaceState` when `replace: true`).
 * - Initial render restores `?tab=` from URL if valid, falling back to `defaultTab`.
 * - Pressing browser Back / Forward updates `activeTab` smoothly without reloading the page.
 */
export function useTabWithHistory({
  defaultTab,
  validateTab,
  preserveUrlTabs,
  paramName = 'tab',
}: UseTabWithHistoryOptions) {
  const [activeTab, setActiveTabState] = useState<string>(() => {
    const fromUrl = readTabFromUrl(paramName);
    if (fromUrl && (!validateTab || validateTab(fromUrl))) {
      return fromUrl;
    }
    return defaultTab;
  });

  const validateTabRef = useRef(validateTab);
  validateTabRef.current = validateTab;

  const preserveUrlTabsRef = useRef(preserveUrlTabs);
  preserveUrlTabsRef.current = preserveUrlTabs;

  const onPopTab = useCallback((nextTab: string) => {
    setActiveTabState(nextTab);
  }, []);

  const configuredRef = useRef(false);
  useEffect(() => {
    if (!configuredRef.current) {
      configuredRef.current = true;
      navigationCoordinator.configureTabController({
        initialTab: activeTab,
        defaultTab,
        paramName,
        validateTab: (candidate) =>
          validateTabRef.current ? validateTabRef.current(candidate) : true,
        preserveUrlTabs: preserveUrlTabsRef.current,
        onPopTab,
      });
    } else {
      navigationCoordinator.updateTabConfig({
        defaultTab,
        validateTab: (candidate) =>
          validateTabRef.current ? validateTabRef.current(candidate) : true,
        preserveUrlTabs: preserveUrlTabsRef.current,
        onPopTab,
      });
    }

    return () => {
      // Unregister only on full unmount
    };
  }, [defaultTab, paramName, onPopTab]);

  useEffect(() => {
    return () => {
      navigationCoordinator.unregisterTabController(onPopTab);
    };
  }, [onPopTab]);

  const navigateTab = useCallback(
    (
      nextTabOrUpdater: string | ((prev: string) => string),
      options?: NavigateTabOptions
    ) => {
      if (typeof nextTabOrUpdater === 'function') {
        setActiveTabState((prev) => {
          const computed = nextTabOrUpdater(prev);
          if (computed === prev && !options?.force) return prev;
          navigationCoordinator.navigateTab(computed, () => {}, {
            ...options,
            force: true,
          });
          return computed;
        });
        return;
      }
      navigationCoordinator.navigateTab(nextTabOrUpdater, setActiveTabState, options);
    },
    []
  );

  const navigateBackOrTab = useCallback((fallbackTab: string) => {
    navigationCoordinator.navigateBackOrTab(fallbackTab, setActiveTabState);
  }, []);

  return {
    activeTab,
    setActiveTab: navigateTab,
    navigateTab,
    navigateBackOrTab,
  };
}

/**
 * Hooks any Modal / Drawer / Popup into Browser Back (and mobile swipe-Back):
 * - Opening the modal pushes `{ modalOpen: true, modalId }` onto History API.
 * - Pressing Back closes ONLY the topmost modal without leaving the current tab.
 * - Closing via X / backdrop / Escape cleans up the pushed history entry via `history.back()`.
 * - Supports unsaved-changes interception (`hasUnsavedChanges` + optional `onBackBlocked`).
 */
export function useModalBack({
  isOpen,
  modalId,
  onClose,
  hasUnsavedChanges = false,
  unsavedMessage = DEFAULT_UNSAVED_MESSAGE,
  onBackBlocked,
}: UseModalBackOptions): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const hasUnsavedRef = useRef(hasUnsavedChanges);
  hasUnsavedRef.current = hasUnsavedChanges;

  const messageRef = useRef(unsavedMessage);
  messageRef.current = unsavedMessage;

  const onBackBlockedRef = useRef(onBackBlocked);
  onBackBlockedRef.current = onBackBlocked;

  useEffect(() => {
    if (!isOpen) return;

    const token = navigationCoordinator.openModal({
      modalId,
      getHasUnsavedChanges: () => hasUnsavedRef.current,
      getGuardMessage: () => messageRef.current,
      onClose: () => onCloseRef.current(),
      getOnBackBlocked: () => onBackBlockedRef.current,
    });

    return () => {
      navigationCoordinator.closeModalCleanup(token);
    };
  }, [isOpen, modalId]);
}

/**
 * Protects any form/editor view (e.g. ExamCreator) from accidental Back navigation
 * or tab switching while there are unsaved changes.
 */
export function useNavigationGuard(
  isDirty: boolean,
  message: string = DEFAULT_UNSAVED_MESSAGE
): void {
  const guardId = useId();
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  const messageRef = useRef(message);
  messageRef.current = message;

  useEffect(() => {
    return navigationCoordinator.registerGuard({
      id: guardId,
      getIsDirty: () => isDirtyRef.current,
      getMessage: () => messageRef.current,
    });
  }, [guardId]);

  // Also warn before full browser refresh / closing tab when dirty
  useEffect(() => {
    if (!isDirty || typeof window === 'undefined') return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = messageRef.current;
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);
}

/**
 * Subscribes to active unsaved-changes confirmation requests triggered by
 * browser Back or tab navigation (rendered via `<NavigationConfirmDialog />`).
 */
export function useNavigationConfirmPrompt(): NavigationConfirmRequest | null {
  const [prompt, setPrompt] = useState<NavigationConfirmRequest | null>(null);

  useEffect(() => {
    return navigationCoordinator.subscribeConfirmPrompt(setPrompt);
  }, []);

  return prompt;
}

/**
 * Unified alias export (`useNavigationHistory`) combining tab synchronization and back navigation.
 */
export const useNavigationHistory = useTabWithHistory;
