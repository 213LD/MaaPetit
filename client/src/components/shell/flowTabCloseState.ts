export const FLOW_TAB_HOVER_REVEAL_MS = 350;
export const FLOW_TAB_ACTIVE_ARM_DELAY_MS = 300;
export const FLOW_TAB_HOVER_ARM_DELAY_MS = 200;

export interface FlowTabCloseContext {
  activeId: string | null;
  closableIds: ReadonlySet<string>;
}

export interface FlowTabCloseSnapshot {
  hoverRevealId: string | null;
  hoverArmedId: string | null;
  activeGuardId: string | null;
}

export interface FlowTabCloseVisualState {
  isVisible: boolean;
  isArmed: boolean;
}

export const INITIAL_FLOW_TAB_CLOSE_SNAPSHOT: FlowTabCloseSnapshot = {
  hoverRevealId: null,
  hoverArmedId: null,
  activeGuardId: null,
};

export function getFlowTabCloseVisualState(
  snapshot: FlowTabCloseSnapshot,
  params: { id: string; isActive: boolean; isClosable: boolean },
): FlowTabCloseVisualState {
  if (!params.isClosable) {
    return { isVisible: false, isArmed: false };
  }
  if (params.isActive) {
    return {
      isVisible: true,
      isArmed: snapshot.activeGuardId !== params.id,
    };
  }
  const isVisible = snapshot.hoverRevealId === params.id;
  return {
    isVisible,
    isArmed: isVisible && snapshot.hoverArmedId === params.id,
  };
}

export class FlowTabCloseController {
  private getContext: () => FlowTabCloseContext;
  private onChange: (snapshot: FlowTabCloseSnapshot) => void;
  private snapshot: FlowTabCloseSnapshot = { ...INITIAL_FLOW_TAB_CLOSE_SNAPSHOT };
  private pendingHoverId: string | null = null;
  private hoverRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private hoverArmTimer: ReturnType<typeof setTimeout> | null = null;
  private activeGuardTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    getContext: () => FlowTabCloseContext,
    onChange: (snapshot: FlowTabCloseSnapshot) => void,
  ) {
    this.getContext = getContext;
    this.onChange = onChange;
  }

  getSnapshot(): FlowTabCloseSnapshot {
    return this.snapshot;
  }

  private clearHoverRevealTimer() {
    if (this.hoverRevealTimer !== null) {
      clearTimeout(this.hoverRevealTimer);
      this.hoverRevealTimer = null;
    }
  }

  private clearHoverArmTimer() {
    if (this.hoverArmTimer !== null) {
      clearTimeout(this.hoverArmTimer);
      this.hoverArmTimer = null;
    }
  }

  private clearActiveGuardTimer() {
    if (this.activeGuardTimer !== null) {
      clearTimeout(this.activeGuardTimer);
      this.activeGuardTimer = null;
    }
  }

  private commit(next: FlowTabCloseSnapshot) {
    if (
      next.hoverRevealId === this.snapshot.hoverRevealId &&
      next.hoverArmedId === this.snapshot.hoverArmedId &&
      next.activeGuardId === this.snapshot.activeGuardId
    ) {
      return;
    }
    this.snapshot = next;
    this.onChange(next);
  }

  handlePointerEnter(id: string) {
    this.clearHoverRevealTimer();
    this.clearHoverArmTimer();
    this.pendingHoverId = null;

    const ctx = this.getContext();
    if (!ctx.closableIds.has(id) || ctx.activeId === id) {
      if (this.snapshot.hoverRevealId !== null || this.snapshot.hoverArmedId !== null) {
        this.commit({ ...this.snapshot, hoverRevealId: null, hoverArmedId: null });
      }
      return;
    }

    if (this.snapshot.hoverRevealId !== id) {
      this.commit({ ...this.snapshot, hoverRevealId: null, hoverArmedId: null });
    }

    this.pendingHoverId = id;
    this.hoverRevealTimer = setTimeout(() => {
      this.hoverRevealTimer = null;
      const latest = this.getContext();
      if (this.pendingHoverId !== id || !latest.closableIds.has(id) || latest.activeId === id) {
        return;
      }
      this.pendingHoverId = null;
      this.commit({ ...this.snapshot, hoverRevealId: id, hoverArmedId: null });

      this.clearHoverArmTimer();
      this.hoverArmTimer = setTimeout(() => {
        this.hoverArmTimer = null;
        const armedCtx = this.getContext();
        if (
          this.snapshot.hoverRevealId !== id ||
          !armedCtx.closableIds.has(id) ||
          armedCtx.activeId === id
        ) {
          return;
        }
        this.commit({ ...this.snapshot, hoverArmedId: id });
      }, FLOW_TAB_HOVER_ARM_DELAY_MS);
    }, FLOW_TAB_HOVER_REVEAL_MS);
  }

  handlePointerLeave(id: string) {
    if (this.pendingHoverId === id) {
      this.pendingHoverId = null;
      this.clearHoverRevealTimer();
    }
    if (this.snapshot.hoverRevealId === id || this.snapshot.hoverArmedId === id) {
      this.clearHoverArmTimer();
      this.commit({ ...this.snapshot, hoverRevealId: null, hoverArmedId: null });
    }
  }

  handlePointerDown(id: string) {
    if (this.pendingHoverId === id && this.snapshot.hoverRevealId !== id) {
      this.pendingHoverId = null;
      this.clearHoverRevealTimer();
    }
  }

  handleActiveChange(prevActiveId: string | null, nextActiveId: string | null) {
    this.clearActiveGuardTimer();

    let nextHoverRevealId = this.snapshot.hoverRevealId;
    let nextHoverArmedId = this.snapshot.hoverArmedId;
    if (nextActiveId !== null) {
      if (this.pendingHoverId === nextActiveId) {
        this.pendingHoverId = null;
        this.clearHoverRevealTimer();
      }
      if (nextHoverRevealId === nextActiveId || nextHoverArmedId === nextActiveId) {
        this.clearHoverArmTimer();
        nextHoverRevealId = null;
        nextHoverArmedId = null;
      }
    }

    const ctx = this.getContext();
    const shouldGuard =
      prevActiveId !== null &&
      nextActiveId !== null &&
      prevActiveId !== nextActiveId &&
      ctx.closableIds.has(nextActiveId);

    const nextActiveGuardId = shouldGuard ? nextActiveId : null;
    this.commit({
      hoverRevealId: nextHoverRevealId,
      hoverArmedId: nextHoverArmedId,
      activeGuardId: nextActiveGuardId,
    });

    if (shouldGuard && nextActiveId !== null) {
      this.activeGuardTimer = setTimeout(() => {
        this.activeGuardTimer = null;
        if (this.snapshot.activeGuardId !== nextActiveId) {
          return;
        }
        this.commit({ ...this.snapshot, activeGuardId: null });
      }, FLOW_TAB_ACTIVE_ARM_DELAY_MS);
    }
  }

  syncContext() {
    const ctx = this.getContext();

    if (
      this.pendingHoverId !== null &&
      (!ctx.closableIds.has(this.pendingHoverId) || ctx.activeId === this.pendingHoverId)
    ) {
      this.pendingHoverId = null;
      this.clearHoverRevealTimer();
    }

    let nextHoverRevealId = this.snapshot.hoverRevealId;
    let nextHoverArmedId = this.snapshot.hoverArmedId;
    if (
      nextHoverRevealId !== null &&
      (!ctx.closableIds.has(nextHoverRevealId) || ctx.activeId === nextHoverRevealId)
    ) {
      this.clearHoverArmTimer();
      nextHoverRevealId = null;
      nextHoverArmedId = null;
    } else if (
      nextHoverArmedId !== null &&
      (!ctx.closableIds.has(nextHoverArmedId) || ctx.activeId === nextHoverArmedId)
    ) {
      this.clearHoverArmTimer();
      nextHoverArmedId = null;
    }

    let nextActiveGuardId = this.snapshot.activeGuardId;
    if (
      nextActiveGuardId !== null &&
      (!ctx.closableIds.has(nextActiveGuardId) || ctx.activeId !== nextActiveGuardId)
    ) {
      this.clearActiveGuardTimer();
      nextActiveGuardId = null;
    }

    this.commit({
      hoverRevealId: nextHoverRevealId,
      hoverArmedId: nextHoverArmedId,
      activeGuardId: nextActiveGuardId,
    });
  }

  dispose() {
    this.pendingHoverId = null;
    this.clearHoverRevealTimer();
    this.clearHoverArmTimer();
    this.clearActiveGuardTimer();
    this.snapshot = { ...INITIAL_FLOW_TAB_CLOSE_SNAPSHOT };
  }
}
