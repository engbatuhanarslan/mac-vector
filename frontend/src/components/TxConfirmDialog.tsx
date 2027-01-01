import { useLayoutEffect, useRef } from 'react';
import type { TxStartPlan } from '../utils/txBatch';
import { formatCanIdHex, normalizeDisplayDataHex } from '../utils/txMessageList';
import './TxMessages.css';

interface TxConfirmDialogProps {
  plan: TxStartPlan;
  onConfirm: () => void;
  onCancel: () => void;
}

const kbit = (bitrate: number) => Math.round(bitrate / 1000);

/** One question for all chosen messages. It sends nothing and asks for no token itself. */
export function TxConfirmDialog({ plan, onConfirm, onCancel }: TxConfirmDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);

  // A layout effect, because closing gives the focus back only while the dialog is still in the page.
  useLayoutEffect(() => {
    const element = dialog.current;
    // React does not run autofocus for a dialog, so choose the safe button here.
    element?.showModal();
    element?.querySelector<HTMLButtonElement>('#btn-tx-confirm-cancel')?.focus();
    return () => element?.close();
  }, []);

  const count = plan.items.length;
  const physical = [...new Set(plan.items.filter((item) => item.physical).map((item) => item.def.channel))];
  return (
    <dialog
      ref={dialog}
      className="tx-confirm"
      role="alertdialog"
      aria-labelledby="tx-confirm-title"
      aria-describedby="tx-confirm-help"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id="tx-confirm-title">Send on the real CAN bus?</h2>
      <p id="tx-confirm-help">
        {physical.join(', ')} {physical.length === 1 ? 'is' : 'are'} connected to real hardware. Check
        every message before you start. Cyclic messages repeat until you stop them.
      </p>
      <div className="tx-confirm-scroll" tabIndex={0} role="region" aria-label="Messages to send">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Message</th>
              <th scope="col">Channel</th>
              <th scope="col">Adapter</th>
              <th scope="col">Bitrate</th>
              <th scope="col">ID</th>
              <th scope="col">Data</th>
              <th scope="col">Cycle</th>
            </tr>
          </thead>
          <tbody>
            {plan.items.map(({ def, channel }) => (
              <tr key={def.id}>
                <td>{def.name}</td>
                <td className="mono">{def.channel}</td>
                <td className="mono">
                  {channel.interface}:{channel.hardware_channel}
                </td>
                <td className="mono">
                  {kbit(channel.bitrate)}
                  {def.is_fd ? ` / ${kbit(channel.data_bitrate)}` : ''} kbit/s
                </td>
                <td className="mono">
                  {def.id_hex || formatCanIdHex(def.arbitration_id, Boolean(def.is_extended))}
                </td>
                <td className="mono">{normalizeDisplayDataHex(def.data_hex) || 'no data'}</td>
                <td>{def.periodic ? `every ${def.period_ms} ms` : 'once'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {plan.skipped.length > 0 && (
        <p>
          Not included: {plan.skipped.map(({ name, reason }) => `${name} (${reason.replace(/\.$/, '')})`).join(', ')}.
        </p>
      )}
      <div className="tx-confirm-actions">
        <button id="btn-tx-confirm-cancel" type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button id="btn-tx-confirm-start" type="button" className="btn btn-start" onClick={onConfirm}>
          Confirm and start {count} {count === 1 ? 'message' : 'messages'}
        </button>
      </div>
    </dialog>
  );
}
