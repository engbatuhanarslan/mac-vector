import React, { useEffect, useRef, useState } from 'react';
import type { EngineStatusSnapshot } from '../types';
import { formatShortcut } from '../utils/platformGuidance';
import type { PulseTheme } from '../utils/pulseTheme';
import {
  DEFAULT_GRAPHICS_VIEW_PREFIX,
  DEFAULT_TRACE_VIEW_PREFIX,
  MAX_VIEW_NAME_LENGTH,
  shouldShowViewSublist,
  type WorkspaceViewSummary,
} from '../utils/workspaceViews';
import type { WorkspaceTab } from './TopToolbar';
import {
  IconActivity,
  IconBarChart,
  IconCode,
  IconColumns,
  IconDatabase,
  IconEdit,
  IconGauge,
  IconLayoutGrid,
  IconList,
  IconMoon,
  IconPanelLeftClose,
  IconPanelLeftOpen,
  IconPlay,
  IconPlus,
  IconSearch,
  IconSend,
  IconSettings,
  IconStop,
  IconSun,
  IconTrash,
  IconTree,
  IconX,
  IconZap,
} from './Icons';

interface PulseSidebarProps {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  theme: PulseTheme;
  onToggleTheme: () => void;
  status: EngineStatusSnapshot;
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  onToggleMeasurement: () => void;
  onOpenDbc: () => void;
  onClearBuffers: () => void;
  searchInputRef: React.RefObject<HTMLInputElement>;
  searchValue: string;
  onSearchChange: (val: string) => void;
  onSearchSubmit: () => void;
  projectControls?: React.ReactNode;
  activePlotCount: number;
  activeLimitAlertCount: number;
  timingAlertCount: number;
  errorFrameCount: number;
  dbcCount: number;
  traceViews?: WorkspaceViewSummary[];
  activeTraceViewId?: string;
  onSelectTraceView?: (id: string) => void;
  onCreateTraceView?: () => void;
  onRenameTraceView?: (id: string, name: string) => void;
  onCloseTraceView?: (id: string) => void;
  graphicsViews?: WorkspaceViewSummary[];
  activeGraphicsViewId?: string;
  onSelectGraphicsView?: (id: string) => void;
  onCreateGraphicsView?: () => void;
  onRenameGraphicsView?: (id: string, name: string) => void;
  onCloseGraphicsView?: (id: string) => void;
}

interface NavEntry {
  id: WorkspaceTab;
  domId: string;
  label: string;
  shortcut?: string;
  icon: React.ReactNode;
  badge?: number;
  badgeTone?: 'info' | 'warn' | 'alert';
}

type MultiViewKind = 'trace' | 'graphics';

export const PulseSidebar: React.FC<PulseSidebarProps> = ({
  collapsed,
  onToggleCollapsed,
  theme,
  onToggleTheme,
  status,
  activeTab,
  onSelectTab,
  onToggleMeasurement,
  onOpenDbc,
  onClearBuffers,
  searchInputRef,
  searchValue,
  onSearchChange,
  onSearchSubmit,
  projectControls,
  activePlotCount,
  activeLimitAlertCount,
  timingAlertCount,
  errorFrameCount,
  dbcCount,
  traceViews = [],
  activeTraceViewId,
  onSelectTraceView,
  onCreateTraceView,
  onRenameTraceView,
  onCloseTraceView,
  graphicsViews = [],
  activeGraphicsViewId,
  onSelectGraphicsView,
  onCreateGraphicsView,
  onRenameGraphicsView,
  onCloseGraphicsView,
}) => {
  const [editingView, setEditingView] = useState<{
    kind: MultiViewKind;
    id: string;
    draft: string;
  } | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const skipNextBlurCommitRef = useRef<boolean>(false);

  useEffect(() => {
    if (editingView && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [editingView?.kind, editingView?.id]);

  // Cancel any active inline rename if the sidebar collapses
  useEffect(() => {
    if (collapsed && editingView) {
      setEditingView(null);
    }
  }, [collapsed, editingView]);

  const startRename = (kind: MultiViewKind, view: WorkspaceViewSummary) => {
    skipNextBlurCommitRef.current = false;
    setEditingView({ kind, id: view.id, draft: view.name });
  };

  const commitRename = () => {
    if (!editingView) return;
    const { kind, id, draft } = editingView;
    setEditingView(null);
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (kind === 'trace') {
      onRenameTraceView?.(id, trimmed);
    } else {
      onRenameGraphicsView?.(id, trimmed);
    }
  };

  const cancelRename = (focusViewId?: string) => {
    skipNextBlurCommitRef.current = true;
    setEditingView(null);
    if (focusViewId) {
      window.setTimeout(() => {
        const el = document.getElementById(`nav-view-${focusViewId}`);
        el?.focus();
      }, 0);
    }
  };

  const stateLabel = status.replaying
    ? 'Replay'
    : status.running
    ? 'Live'
    : 'Stopped';
  const stateClass = status.replaying
    ? 'is-replay'
    : status.running
    ? 'is-live'
    : '';

  const caps = status.platform_capabilities;
  const kbd = (key: string) => formatShortcut(key, caps, 'symbol');
  const kbdText = (key: string) => formatShortcut(key, caps, 'text');

  const navItems: NavEntry[] = [
    {
      id: 'trace',
      domId: 'tab-trace',
      label: 'Trace Monitor',
      shortcut: kbd('1'),
      icon: <IconList size={15} />,
      badge: errorFrameCount > 0 ? errorFrameCount : undefined,
      badgeTone: 'alert',
    },
    {
      id: 'graphics',
      domId: 'tab-graphics',
      label: 'Graphics Plotter',
      shortcut: kbd('2'),
      icon: <IconActivity size={15} />,
      badge:
        activeLimitAlertCount > 0
          ? activeLimitAlertCount
          : activePlotCount > 0
          ? activePlotCount
          : undefined,
      badgeTone: activeLimitAlertCount > 0 ? 'alert' : 'info',
    },
    {
      id: 'split_trace_graphics',
      domId: 'tab-split-trace-graphics',
      label: 'Split: Trace + Graphics',
      shortcut: kbd('3'),
      icon: <IconColumns size={15} />,
    },
    {
      id: 'dashboard',
      domId: 'tab-dashboard',
      label: 'Signal Dashboard',
      shortcut: kbd('6'),
      icon: <IconLayoutGrid size={15} />,
    },
    {
      id: 'candb',
      domId: 'tab-candb',
      label: 'CANdb++ Studio',
      shortcut: kbd('4'),
      icon: <IconDatabase size={15} />,
      badge: dbcCount > 0 ? dbcCount : undefined,
    },
    {
      id: 'vss',
      domId: 'tab-vss',
      label: 'VSS Signals',
      icon: <IconTree size={15} />,
    },
    {
      id: 'transmit',
      domId: 'tab-transmit',
      label: 'Transmit & Logging',
      shortcut: kbd('5'),
      icon: <IconSend size={15} />,
    },
    {
      id: 'recording_review',
      domId: 'tab-recording-review',
      label: 'Recording Review',
      shortcut: kbd('9'),
      icon: <IconSearch size={15} />,
    },
    {
      id: 'scripts',
      domId: 'tab-scripts',
      label: 'Scripts',
      shortcut: kbd('7'),
      icon: <IconCode size={15} />,
    },
    {
      id: 'statistics',
      domId: 'tab-statistics',
      label: 'Bus Statistics',
      icon: <IconBarChart size={15} />,
      badge: timingAlertCount > 0 ? timingAlertCount : undefined,
      badgeTone: 'warn',
    },
    {
      id: 'ets2',
      domId: 'tab-ets2',
      label: 'ETS2 Telemetry',
      shortcut: kbd('8'),
      icon: <IconGauge size={15} />,
    },
    {
      id: 'bus_config',
      domId: 'tab-bus-config',
      label: 'Bus & Hardware Config',
      icon: <IconSettings size={15} />,
    },
  ];

  const renderMultiViewSublist = (kind: MultiViewKind) => {
    const views = kind === 'trace' ? traceViews : graphicsViews;
    const activeId = kind === 'trace' ? activeTraceViewId : activeGraphicsViewId;
    const defaultFirstName =
      kind === 'trace'
        ? `${DEFAULT_TRACE_VIEW_PREFIX} 1`
        : `${DEFAULT_GRAPHICS_VIEW_PREFIX} 1`;
    const onSelect = kind === 'trace' ? onSelectTraceView : onSelectGraphicsView;
    const onClose = kind === 'trace' ? onCloseTraceView : onCloseGraphicsView;
    const isTabFocused = activeTab === kind;
    const isSplitFocused = activeTab === 'split_trace_graphics';
    const showList = shouldShowViewSublist(views, defaultFirstName);

    if (!showList) return null;

    if (collapsed) {
      if (views.length <= 1) return null;
      return (
        <div
          className="pulse-collapsed-views"
          role="group"
          aria-label={kind === 'trace' ? 'Trace views' : 'Graphics Plotter views'}
        >
          {views.map((view, index) => {
            const isActiveView = view.id === activeId && (isTabFocused || isSplitFocused);
            return (
              <button
                key={view.id}
                id={`nav-view-collapsed-${view.id}`}
                type="button"
                className={`pulse-collapsed-view-pill ${isActiveView ? 'is-active' : ''}`}
                aria-current={view.id === activeId && isTabFocused ? 'page' : undefined}
                aria-label={`Switch to ${view.name}`}
                title={view.name}
                onClick={() => onSelect?.(view.id)}
              >
                {index + 1}
              </button>
            );
          })}
        </div>
      );
    }

    return (
      <div
        className="pulse-subnav-list"
        role="list"
        aria-label={kind === 'trace' ? 'Trace views' : 'Graphics Plotter views'}
      >
        {views.map((view) => {
          const isEditing = editingView?.kind === kind && editingView.id === view.id;
          const isExactActive = isTabFocused && view.id === activeId;
          const isSplitActive = isSplitFocused && view.id === activeId;
          const canClose = views.length > 1;

          return (
            <div
              key={view.id}
              role="listitem"
              className={`pulse-subnav-row ${
                isExactActive ? 'is-active' : isSplitActive ? 'is-split-active' : ''
              }`}
            >
              {isEditing ? (
                <input
                  ref={renameInputRef}
                  id={`inp-rename-${view.id}`}
                  type="text"
                  maxLength={MAX_VIEW_NAME_LENGTH}
                  className="pulse-subnav-rename-input"
                  aria-label={`Rename ${view.name}`}
                  value={editingView.draft}
                  onChange={(e) =>
                    setEditingView((curr) =>
                      curr ? { ...curr, draft: e.target.value } : curr
                    )
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      skipNextBlurCommitRef.current = true;
                      commitRename();
                      window.setTimeout(() => {
                        document.getElementById(`nav-view-${view.id}`)?.focus();
                      }, 0);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelRename(view.id);
                    }
                  }}
                  onBlur={() => {
                    if (skipNextBlurCommitRef.current) {
                      skipNextBlurCommitRef.current = false;
                      return;
                    }
                    commitRename();
                  }}
                />
              ) : (
                <>
                  <button
                    id={`nav-view-${view.id}`}
                    type="button"
                    className="pulse-subnav-btn"
                    aria-current={isExactActive ? 'page' : undefined}
                    title={`${view.name} (double-click to rename)`}
                    onClick={() => onSelect?.(view.id)}
                    onDoubleClick={() => startRename(kind, view)}
                  >
                    <span className="pulse-subnav-dot" aria-hidden="true" />
                    <span className="pulse-subnav-label">{view.name}</span>
                    {typeof view.count === 'number' && view.count > 0 && (
                      <span className="pulse-subnav-count">{view.count}</span>
                    )}
                  </button>

                  <div className="pulse-subnav-actions">
                    <button
                      id={`btn-rename-view-${view.id}`}
                      type="button"
                      className="pulse-subnav-action-btn"
                      aria-label={`Rename ${view.name}`}
                      title={`Rename ${view.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        startRename(kind, view);
                      }}
                    >
                      <IconEdit size={11} />
                    </button>
                    {canClose && (
                      <button
                        id={`btn-close-view-${view.id}`}
                        type="button"
                        className="pulse-subnav-action-btn is-close"
                        aria-label={`Close ${view.name}`}
                        title={`Close ${view.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (editingView?.kind === kind && editingView.id === view.id) {
                            setEditingView(null);
                          }
                          onClose?.(view.id);
                        }}
                      >
                        <IconX size={11} />
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <aside
      className={`pulse-sidebar ${collapsed ? 'is-collapsed' : ''}`}
      aria-label="Primary Workspace Navigation"
    >
      {/* Brand + State Pill + Obvious Sidebar Toggle */}
      <div className="pulse-brand-row">
        <div className="pulse-brand-link" title={`MacVector — ${stateLabel}`}>
          <span className="pulse-brand-icon" aria-hidden="true">
            <IconZap size={16} />
          </span>
          {!collapsed && <span className="pulse-brand-name">MacVector</span>}
        </div>

        <div className="pulse-brand-controls">
          {!collapsed && (
            <span
              className={`pulse-state-pill ${stateClass}`}
              title={`Measurement state: ${stateLabel}`}
            >
              <span
                className={`status-dot ${
                  status.running ? 'live' : status.replaying ? 'warn' : ''
                }`}
                style={{ width: 6, height: 6 }}
              />
              {stateLabel}
            </span>
          )}

          <button
            id="btn-toggle-sidebar"
            type="button"
            className={`pulse-icon-btn pulse-sidebar-toggle ${
              collapsed ? 'is-expand' : 'is-collapse'
            }`}
            onClick={onToggleCollapsed}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
          >
            {collapsed ? (
              <IconPanelLeftOpen size={15} />
            ) : (
              <IconPanelLeftClose size={15} />
            )}
          </button>
        </div>
      </div>

      {/* Search Box */}
      {!collapsed ? (
        <form
          className="pulse-search-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            onSearchSubmit();
          }}
        >
          <span className="pulse-search-icon">
            <IconSearch size={14} />
          </span>
          <input
            ref={searchInputRef}
            id="pulse-sidebar-search"
            type="search"
            className="pulse-search-input"
            placeholder="Search signals, PGNs..."
            aria-label="Search signals, messages, or PGNs (press / to focus)"
            value={searchValue}
            onChange={(e) => onSearchChange(e.target.value)}
          />
          {!searchValue && (
            <span className="pulse-search-kbd" aria-hidden="true">
              /
            </span>
          )}
        </form>
      ) : (
        <button
          type="button"
          className="pulse-icon-btn"
          title="Search signals & messages (/)"
          aria-label="Expand sidebar to search signals"
          onClick={() => {
            onToggleCollapsed();
            window.setTimeout(() => searchInputRef.current?.focus(), 60);
          }}
        >
          <IconSearch size={15} />
        </button>
      )}

      {/* Scrollable Sections */}
      <div className="pulse-sidebar-scroll">
        <div className="pulse-nav-section" role="group" aria-label="Quick Access">
          {!collapsed && <div className="pulse-section-label">Quick Access</div>}
          <button
            type="button"
            className={`pulse-nav-item ${
              status.running ? 'is-danger-tint' : 'is-live-tint'
            }`}
            onClick={onToggleMeasurement}
            title={
              status.running
                ? `Stop Measurement (${kbdText('R')} / F9)`
                : `Start Measurement (${kbdText('R')} / F9)`
            }
          >
            <span className="pulse-nav-icon">
              {status.running ? <IconStop size={15} /> : <IconPlay size={15} />}
            </span>
            {!collapsed && (
              <>
                <span className="pulse-nav-label">
                  {status.running ? 'Stop Measurement' : 'Start Measurement'}
                </span>
                <span className="pulse-nav-kbd">{kbd('R')}</span>
              </>
            )}
          </button>

          <button
            id="btn-global-load-dbc"
            type="button"
            className="pulse-nav-item"
            onClick={onOpenDbc}
            title={`Load a .dbc Database File (${kbdText('O')})`}
          >
            <span className="pulse-nav-icon">
              <IconDatabase size={15} />
            </span>
            {!collapsed && (
              <>
                <span className="pulse-nav-label">Load DBC</span>
                <span className="pulse-nav-kbd">{kbd('O')}</span>
              </>
            )}
          </button>

          <button
            id="btn-clear-buffers"
            type="button"
            className="pulse-nav-item"
            onClick={onClearBuffers}
            title={`Clear Trace and Graphics Signal Buffers (${kbdText('K')})`}
          >
            <span className="pulse-nav-icon">
              <IconTrash size={15} />
            </span>
            {!collapsed && (
              <>
                <span className="pulse-nav-label">Clear Trace</span>
                <span className="pulse-nav-kbd">{kbd('K')}</span>
              </>
            )}
          </button>
        </div>

        <nav className="pulse-nav-section" aria-label="Workspace Windows">
          {!collapsed && <div className="pulse-section-label">Workspace</div>}
          {navItems.map((item) => {
            const isActive = activeTab === item.id;
            const isMultiViewEntry = item.id === 'trace' || item.id === 'graphics';
            const multiKind: MultiViewKind | null =
              item.id === 'trace'
                ? 'trace'
                : item.id === 'graphics'
                ? 'graphics'
                : null;
            const onCreateView =
              multiKind === 'trace'
                ? onCreateTraceView
                : multiKind === 'graphics'
                ? onCreateGraphicsView
                : undefined;
            const addButtonId =
              multiKind === 'trace'
                ? 'btn-add-trace-view'
                : multiKind === 'graphics'
                ? 'btn-add-graphics-view'
                : undefined;
            const addButtonLabel =
              multiKind === 'trace'
                ? 'New Trace view'
                : multiKind === 'graphics'
                ? 'New Graphics Plotter view'
                : undefined;
            const countClass =
              item.badgeTone === 'alert'
                ? 'is-alert'
                : item.badgeTone === 'warn'
                ? 'is-warn'
                : item.badgeTone === 'info'
                ? 'is-info'
                : '';

            const navButton = (
              <button
                id={item.domId}
                type="button"
                aria-current={isActive ? 'page' : undefined}
                className={`pulse-nav-item ${isActive ? 'is-active' : ''}`}
                onClick={() => onSelectTab(item.id)}
                title={
                  item.shortcut ? `${item.label} (${item.shortcut})` : item.label
                }
              >
                <span className="pulse-nav-icon">{item.icon}</span>
                {!collapsed && (
                  <>
                    <span className="pulse-nav-label">{item.label}</span>
                    {typeof item.badge === 'number' && (
                      <span className={`pulse-nav-count ${countClass}`}>
                        {item.badge > 99 ? '99+' : item.badge}
                      </span>
                    )}
                    {typeof item.badge !== 'number' && item.shortcut && (
                      <span className="pulse-nav-kbd">{item.shortcut}</span>
                    )}
                  </>
                )}
                {collapsed &&
                  typeof item.badge === 'number' &&
                  item.badgeTone === 'alert' && (
                    <span className="pulse-nav-count-dot" aria-hidden="true" />
                  )}
              </button>
            );

            if (!isMultiViewEntry || !multiKind) {
              return <React.Fragment key={item.id}>{navButton}</React.Fragment>;
            }

            return (
              <div key={item.id} className="pulse-nav-group">
                {!collapsed && onCreateView ? (
                  <div className="pulse-nav-row">
                    {navButton}
                    <button
                      id={addButtonId}
                      type="button"
                      className="pulse-nav-add-btn"
                      onClick={onCreateView}
                      title={addButtonLabel}
                      aria-label={addButtonLabel}
                    >
                      <IconPlus size={13} />
                    </button>
                  </div>
                ) : (
                  navButton
                )}
                {renderMultiViewSublist(multiKind)}
              </div>
            );
          })}
        </nav>
      </div>

      {/* Footer: Project & Theme */}
      <div className="pulse-sidebar-footer">
        {!collapsed && projectControls && (
          <div className="pulse-project-wrap">{projectControls}</div>
        )}

        <div className="pulse-footer-row">
          <button
            id="btn-toggle-theme"
            type="button"
            className={collapsed ? 'pulse-icon-btn' : 'pulse-nav-item'}
            style={
              collapsed ? undefined : { flex: 1, minHeight: 32, padding: '4px 8px' }
            }
            onClick={onToggleTheme}
            title={
              theme === 'dark'
                ? 'Switch to Light (Pulse) Theme'
                : 'Switch to Dark Instrument Theme'
            }
            aria-label={
              theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
            }
          >
            <span className="pulse-nav-icon">
              {theme === 'dark' ? <IconSun size={15} /> : <IconMoon size={15} />}
            </span>
            {!collapsed && (
              <span className="pulse-nav-label">
                {theme === 'dark' ? 'Light theme' : 'Dark theme'}
              </span>
            )}
          </button>
        </div>
      </div>
    </aside>
  );
};
