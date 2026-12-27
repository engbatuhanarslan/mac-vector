import { useEffect, useRef, useState } from 'react';
import type { EngineStatusSnapshot } from '../types';
import './ConnectionLossDialog.css';

interface ConnectionState {
  status: EngineStatusSnapshot;
  wsConnected: boolean;
}

export function connectionLosses(previous: ConnectionState, current: ConnectionState) {
  const engine = previous.wsConnected && !current.wsConnected;
  const channels: string[] = [];
  if (previous.status.running && current.status.running) {
    for (const [id, channel] of Object.entries(current.status.channels)) {
      if (previous.status.channels[id]?.status === 'connected' && channel.status !== 'connected') {
        channels.push(id);
      }
    }
  }
  return { engine, channels };
}

export function ConnectionLossDialog({ status, wsConnected }: ConnectionState) {
  const previous = useRef({ status, wsConnected });
  const dialog = useRef<HTMLDialogElement>(null);
  const [notice, setNotice] = useState<ReturnType<typeof connectionLosses> | null>(null);

  useEffect(() => {
    const current = { status, wsConnected };
    const lost = connectionLosses(previous.current, current);
    // Advance even after dismissal so repeated offline snapshots stay silent.
    previous.current = current;
    if (!lost.engine && !lost.channels.length) return;
    setNotice(open => open ? {
      engine: open.engine || lost.engine,
      channels: [...new Set([...open.channels, ...lost.channels])],
    } : lost);
  }, [status, wsConnected]);

  useEffect(() => {
    if (notice && !dialog.current?.open) dialog.current?.showModal();
  }, [notice]);

  if (!notice) return null;
  return (
    <dialog ref={dialog} className="connection-loss" role="alertdialog"
      aria-labelledby="loss-title" aria-describedby="loss-details"
      onClose={() => setNotice(null)} onKeyDown={event => event.stopPropagation()}>
      <h2 id="loss-title">Connection lost</h2>
      <div id="loss-details" aria-live="polite">
        {notice.channels.length > 0 && (
          <p>
            <strong className="mono">{notice.channels.join(', ')}</strong> disconnected.
            Check the adapter and review the connection in <b>Bus &amp; Hardware Config</b>.
          </p>
        )}
        {notice.engine && (
          <p>The MacVector engine connection was interrupted.{' '}
            {wsConnected ? 'The connection is back.' : 'Reconnecting automatically…'}
          </p>
        )}
      </div>
      <form method="dialog">
        <button className="btn btn-primary" type="submit">Close</button>
      </form>
    </dialog>
  );
}
