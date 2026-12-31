export const COMPACT_VIEWPORT_MAX_WIDTH = 1180;

export interface ResponsiveShellPanelState {
  isCompactViewport: boolean;
  sidebarCollapsed: boolean;
  railCollapsed: boolean;
  sidebarOverlay: boolean;
  railOverlay: boolean;
}

export function isCompactViewportWidth(width: number): boolean {
  return Number.isFinite(width) && width > 0 && width <= COMPACT_VIEWPORT_MAX_WIDTH;
}

/**
 * Resolves effective sidebar and Bus Status rail collapse/overlay state for the
 * active viewport width.
 * - Wide desktop viewports (> 1180px, e.g. 1440x900 / 1460x920) honor the user's
 *   persisted sidebar/rail collapse preferences in the 3-column grid.
 * - Compact desktop viewports (<= 1180px, including the 1024x680 minimum window)
 *   collapse both side panels by default so the main workspace keeps >90% width,
 *   and open either panel as an overlay drawer on demand without crushing Trace
 *   or the Script Editor.
 */
export function resolveShellPanelState(input: {
  viewportWidth: number;
  wideSidebarCollapsed: boolean;
  wideRailCollapsed: boolean;
  compactSidebarOpen: boolean;
  compactRailOpen: boolean;
}): ResponsiveShellPanelState {
  const compact = isCompactViewportWidth(input.viewportWidth);
  if (!compact) {
    return {
      isCompactViewport: false,
      sidebarCollapsed: input.wideSidebarCollapsed,
      railCollapsed: input.wideRailCollapsed,
      sidebarOverlay: false,
      railOverlay: false,
    };
  }
  return {
    isCompactViewport: true,
    sidebarCollapsed: !input.compactSidebarOpen,
    railCollapsed: !input.compactRailOpen,
    sidebarOverlay: input.compactSidebarOpen,
    railOverlay: input.compactRailOpen,
  };
}
