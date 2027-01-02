import React, { useMemo, useState } from 'react';
import type { EngineStatusSnapshot } from '../types';
import {
  filterAndSortCatalogSignals,
  formatSignalLastSeenAge,
  groupCatalogSignalsByChannel,
  type ActiveCatalogSignal,
} from '../utils/activeSignalCatalog';
import { formatShortcut } from '../utils/platformGuidance';
import { availablePlotPresets, type SignalRef } from '../utils/plotPresets';
import { hexToRgba } from './graphicsConfig';
import type { PlottedSignalConfig } from './GraphicsWindow';

const FAVORITES_KEY = 'macvector.favoriteSignals.v1';

function loadFavorites(): Set<string> {
  try {
    const stored = JSON.parse(window.localStorage.getItem(FAVORITES_KEY) || '[]');
    return new Set(Array.isArray(stored) ? stored.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

interface AddSignalsPanelProps {
  /** Signals received within the last `activeWindowSec` seconds. */
  availableSignals: ActiveCatalogSignal[];
  /** Signals that the bound databases can decode. */
  databaseSignals: SignalRef[];
  plottedSignals: PlottedSignalConfig[];
  onToggleSignal: (key: string, unit?: string) => void;
  activeWindowSec: number;
  onChangeActiveWindowSec: (sec: number) => void;
  hasBoundDatabase: boolean;
  status?: EngineStatusSnapshot;
  wsConnected: boolean;
}

export const AddSignalsPanel: React.FC<AddSignalsPanelProps> = ({
  availableSignals,
  databaseSignals,
  plottedSignals,
  onToggleSignal,
  activeWindowSec,
  onChangeActiveWindowSec,
  hasBoundDatabase,
  status,
  wsConnected,
}) => {
  const [search, setSearch] = useState('');
  const [favoriteKeys, setFavoriteKeys] = useState<Set<string>>(loadFavorites);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [groupByChannel, setGroupByChannel] = useState(false);

  const toggleFavorite = (key: string) => {
    setFavoriteKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      try {
        window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const listed = useMemo(
    () =>
      filterAndSortCatalogSignals(availableSignals, {
        searchQuery: search,
        favorites: favoriteKeys,
        favoritesOnly,
      }),
    [availableSignals, search, favoriteKeys, favoritesOnly]
  );
  const presets = useMemo(
    () => availablePlotPresets(databaseSignals, availableSignals),
    [databaseSignals, availableSignals]
  );
  const plottedByKey = new Map(plottedSignals.map((s) => [s.key, s]));
  const isFiltered = search.trim().length > 0 || favoritesOnly;
  const clearFilter = () => {
    setSearch('');
    setFavoritesOnly(false);
  };
  const nowMono = typeof performance !== 'undefined' ? performance.now() : 0;

  const renderRow = (item: ActiveCatalogSignal) => {
    const plotted = plottedByKey.get(item.key);
    const isFavorite = favoriteKeys.has(item.key);
    return (
      <div
        key={item.key}
        className={`catalog-row ${plotted ? 'is-plotted' : ''}`}
        style={plotted ? { borderColor: hexToRgba(plotted.color, 0.45) } : undefined}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', JSON.stringify({ key: item.key, unit: item.unit }));
        }}
      >
        <button
          id={`btn-fav-${item.channel}-${item.message}-${item.signal}`}
          type="button"
          className={`catalog-star ${isFavorite ? 'is-favorite' : ''}`}
          aria-pressed={isFavorite}
          aria-label={`Favorite ${item.key}`}
          onClick={() => toggleFavorite(item.key)}
          title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
        >
          {isFavorite ? '★' : '☆'}
        </button>
        <div className="catalog-text">
          <div className="catalog-name mono" style={plotted ? { color: plotted.color } : undefined}>
            {item.signal} {item.unit ? `(${item.unit})` : ''}
          </div>
          <div className="catalog-source text-muted-xs">
            <span>
              {item.channel} · {item.message}
            </span>
            {typeof item.lastSeenMonoMs === 'number' && (
              <span className="mono">seen {formatSignalLastSeenAge(item.lastSeenMonoMs, nowMono)}</span>
            )}
          </div>
        </div>
        <button
          id={`btn-toggle-plot-${item.channel}-${item.message}-${item.signal}`}
          type="button"
          className={`btn btn-xs ${plotted ? 'btn-primary' : ''}`}
          aria-pressed={Boolean(plotted)}
          onClick={() => onToggleSignal(item.key, item.unit)}
        >
          {plotted ? 'Plotted' : '+ Plot'}
        </button>
      </div>
    );
  };

  const emptyReason = !wsConnected ? (
    <>The connection to the MacVector engine is lost. Waiting to reconnect…</>
  ) : status && !status.running && !status.replaying ? (
    <>
      Measurement is stopped. Press{' '}
      <strong className="mono">
        Start Measurement ({formatShortcut('R', status?.platform_capabilities)})
      </strong>{' '}
      or replay a recording.
    </>
  ) : !hasBoundDatabase ? (
    <>
      No DBC database is bound to an enabled channel. Load and bind a <code className="mono">.dbc</code>{' '}
      in <strong>Bus &amp; Hardware Config</strong>, so that frames decode into signals.
    </>
  ) : (
    <>
      Waiting for signals. A signal leaves this list {activeWindowSec} s after its last frame. Plotted
      signals stay on the chart.
    </>
  );

  return (
    <>
      <h3 className="section-heading" id="graphics-signal-catalog-heading">
        Add signals ({isFiltered ? `${listed.length}/${availableSignals.length}` : availableSignals.length})
      </h3>

      {presets.length > 0 && (
        <div className="plot-presets">
          {presets.map((preset) => {
            const missing = preset.signals.filter((s) => !plottedByKey.has(s.key));
            return (
              <button
                key={preset.id}
                id={`btn-plot-preset-${preset.id}`}
                type="button"
                className="btn btn-xs"
                disabled={missing.length === 0}
                onClick={() => missing.forEach((s) => onToggleSignal(s.key, s.unit))}
              >
                + {preset.label}
              </button>
            );
          })}
        </div>
      )}

      <div className="catalog-search">
        <input
          id="inp-graphics-signal-search"
          name="graphics_signal_search"
          aria-label="Search signals by name, message or channel"
          type="text"
          className="input"
          placeholder="Search signals…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {isFiltered && (
          <button
            id="btn-graphics-clear-signal-search"
            type="button"
            className="btn btn-xs"
            onClick={clearFilter}
          >
            Clear
          </button>
        )}
      </div>

      <details className="catalog-options">
        <summary>List options</summary>
        <label className="catalog-option">
          <span>Show signals received in the last</span>
          <span className="catalog-option-seconds">
            <input
              id="inp-active-window-sec"
              type="number"
              min={1}
              max={120}
              step={1}
              className="input input-xs mono"
              value={activeWindowSec}
              onChange={(e) => onChangeActiveWindowSec(Number(e.target.value))}
            />
            s
          </span>
        </label>
        <label className="catalog-option">
          <input
            id="btn-catalog-favorites-only"
            type="checkbox"
            checked={favoritesOnly}
            onChange={(e) => setFavoritesOnly(e.target.checked)}
          />
          Favorites only{favoriteKeys.size > 0 ? ` (${favoriteKeys.size})` : ''}
        </label>
        <label className="catalog-option">
          <input
            id="btn-catalog-group-channel"
            type="checkbox"
            checked={groupByChannel}
            onChange={(e) => setGroupByChannel(e.target.checked)}
          />
          Group by channel
        </label>
      </details>

      <div id="graphics-signal-catalog-list" className="catalog-list">
        {availableSignals.length === 0 ? (
          <div id="graphics-catalog-empty-state" className="empty-state-box catalog-empty">
            <strong>No signals received in the last {activeWindowSec} s</strong>
            <div className="text-muted-xs">{emptyReason}</div>
          </div>
        ) : listed.length === 0 ? (
          <div id="graphics-catalog-no-match-state" className="empty-state-box catalog-empty">
            <div className="text-muted-xs">
              {search.trim() ? (
                <>
                  None of the {availableSignals.length} signals matches{' '}
                  <strong className="mono">&ldquo;{search.trim()}&rdquo;</strong>.
                </>
              ) : (
                <>No favorite signal was received in the last {activeWindowSec} s.</>
              )}
            </div>
            <button type="button" className="btn btn-xs" onClick={clearFilter}>
              Show all signals
            </button>
          </div>
        ) : groupByChannel ? (
          groupCatalogSignalsByChannel(listed, favoriteKeys).map((group) => (
            <div key={group.channel} className="catalog-group">
              <div className="catalog-group-title mono">
                <span>{group.channel}</span>
                <span>{group.signals.length}</span>
              </div>
              {group.signals.map(renderRow)}
            </div>
          ))
        ) : (
          listed.map(renderRow)
        )}
      </div>
    </>
  );
};
