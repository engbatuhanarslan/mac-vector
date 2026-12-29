import React from 'react';
import type { EngineStatusSnapshot } from '../types';
import type { PulseTheme } from '../utils/pulseTheme';
import type { WorkspaceTab } from './TopToolbar';
import {
  IconActivity,
  IconBarChart,
  IconColumns,
  IconDatabase,
  IconList,
  IconMoon,
  IconPlay,
  IconSearch,
  IconSend,
  IconSettings,
  IconSidebarLeft,
  IconStop,
  IconSun,
  IconTrash,
  IconTree,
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
}) => {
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

  const navItems: NavEntry[] = [
    {
      id: 'trace',
      domId: 'tab-trace',
      label: 'Trace Monitor',
      shortcut: '⌘1',
      icon: <IconList size={15} />,
      badge: errorFrameCount > 0 ? errorFrameCount : undefined,
      badgeTone: 'alert',
    },
    {
      id: 'graphics',
      domId: 'tab-graphics',
      label: 'Graphics Plotter',
      shortcut: '⌘2',
      icon: <IconActivity size={15} />,
      badge: activeLimitAlertCount > 0 ? activeLimitAlertCount : activePlotCount > 0 ? activePlotCount : undefined,
      badgeTone: activeLimitAlertCount > 0 ? 'alert' : 'info',
    },
    {
      id: 'split_trace_graphics',
      domId: 'tab-split-trace-graphics',
      label: 'Split: Trace + Graphics',
      shortcut: '⌘3',
      icon: <IconColumns size={15} />,
    },
    {
      id: 'candb',
      domId: 'tab-candb',
      label: 'CANdb++ Studio',
      shortcut: '⌘4',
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
      shortcut: '⌘5',
      icon: <IconSend size={15} />,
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
      id: 'bus_config',
      domId: 'tab-bus-config',
      label: 'Bus & Hardware Config',
      icon: <IconSettings size={15} />,
    },
  ];

  return (
    <aside
      className={`pulse-sidebar ${collapsed ? 'is-collapsed' : ''}`}
      aria-label="Primary Workspace Navigation"
    >
      {/* Brand + State Pill */}
      <div className="pulse-brand-row">
        <div className="pulse-brand-link" title={`MacVector — ${stateLabel}`}>
          <span className="pulse-brand-icon" aria-hidden="true">
            <IconZap size={16} />
          </span>
          {!collapsed && <span className="pulse-brand-name">MacVector</span>}
        </div>

        {!collapsed && (
          <span
            className={`pulse-state-pill ${stateClass}`}
            title={`Measurement state: ${stateLabel}`}
          >
            <span
              className={`status-dot ${status.running ? 'live' : status.replaying ? 'warn' : ''}`}
              style={{ width: 6, height: 6 }}
            />
            {stateLabel}
          </span>
        )}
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
            className={`pulse-nav-item ${status.running ? 'is-danger-tint' : 'is-live-tint'}`}
            onClick={onToggleMeasurement}
            title={
              status.running
                ? 'Stop Measurement (Cmd+R / F9)'
                : 'Start Measurement (Cmd+R / F9)'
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
                <span className="pulse-nav-kbd">⌘R</span>
              </>
            )}
          </button>

          <button
            id="btn-global-load-dbc"
            type="button"
            className="pulse-nav-item"
            onClick={onOpenDbc}
            title="Load a .dbc Database File (Cmd+O)"
          >
            <span className="pulse-nav-icon">
              <IconDatabase size={15} />
            </span>
            {!collapsed && (
              <>
                <span className="pulse-nav-label">Load DBC</span>
                <span className="pulse-nav-kbd">⌘O</span>
              </>
            )}
          </button>

          <button
            id="btn-clear-buffers"
            type="button"
            className="pulse-nav-item"
            onClick={onClearBuffers}
            title="Clear Trace and Graphics Signal Buffers (Cmd+K)"
          >
            <span className="pulse-nav-icon">
              <IconTrash size={15} />
            </span>
            {!collapsed && (
              <>
                <span className="pulse-nav-label">Clear Trace</span>
                <span className="pulse-nav-kbd">⌘K</span>
              </>
            )}
          </button>
        </div>

        <nav className="pulse-nav-section" aria-label="Workspace Windows">
          {!collapsed && <div className="pulse-section-label">Workspace</div>}
          {navItems.map((item) => {
            const isActive = activeTab === item.id;
            const countClass =
              item.badgeTone === 'alert'
                ? 'is-alert'
                : item.badgeTone === 'warn'
                ? 'is-warn'
                : item.badgeTone === 'info'
                ? 'is-info'
                : '';
            return (
              <button
                key={item.id}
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
          })}
        </nav>
      </div>

      {/* Footer: Project, Theme, Settings & Collapse */}
      <div className="pulse-sidebar-footer">
        {!collapsed && projectControls && (
          <div className="pulse-project-wrap">{projectControls}</div>
        )}

        <div className="pulse-footer-row">
          <button
            id="btn-toggle-theme"
            type="button"
            className={collapsed ? 'pulse-icon-btn' : 'pulse-nav-item'}
            style={collapsed ? undefined : { flex: 1, minHeight: 32, padding: '4px 8px' }}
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

          <button
            id="btn-toggle-sidebar"
            type="button"
            className="pulse-icon-btn"
            onClick={onToggleCollapsed}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
          >
            <IconSidebarLeft size={15} />
          </button>
        </div>
      </div>
    </aside>
  );
};
