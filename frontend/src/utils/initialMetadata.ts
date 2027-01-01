import type { ChannelConfig, DbcDetail, DbcSummary, EngineStatusSnapshot } from '../types';

export interface WorkspaceMetadata {
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  dbcs: DbcSummary[];
  dbcDetails: Record<string, DbcDetail>;
}

export interface InitialMetadataSource {
  getChannels: () => Promise<{ configs: Record<string, ChannelConfig>; status: EngineStatusSnapshot }>;
  listDbcs: () => Promise<DbcSummary[]>;
  getDbcDetail: (dbcId: string) => Promise<DbcDetail>;
  /** Stores its own result. Rejects when the scan fails. */
  refreshHardware: () => Promise<void>;
}

/**
 * Loads channels and DBCs, and starts the hardware scan next to them. A driver that hangs delays
 * the scan for seconds, so the workspace never waits for it or depends on its result.
 */
export async function loadInitialMetadata(
  source: InitialMetadataSource,
  onWorkspace: (workspace: WorkspaceMetadata) => void,
  onScanFailed: (message: string) => void
): Promise<void> {
  const scan = source.refreshHardware().catch((err) => onScanFailed(errorText(err)));
  try {
    const [{ configs, status }, dbcs] = await Promise.all([source.getChannels(), source.listDbcs()]);
    const details = await Promise.all(
      dbcs.map(async (d) => [d.dbc_id, await source.getDbcDetail(d.dbc_id)] as const)
    );
    onWorkspace({ channels: configs, status, dbcs, dbcDetails: Object.fromEntries(details) });
  } catch {
    // Backend still warming up
  }
  await scan;
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
