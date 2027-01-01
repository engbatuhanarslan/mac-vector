export type PlatformName = 'macos' | 'linux' | 'windows';

export interface FeatureAvailability {
  available: boolean;
  reason: string | null;
}

/** Mirrors PlatformCapabilities in backend/macvector/models.py. */
export interface PlatformCapabilities {
  platform: PlatformName;
  scripts: FeatureAvailability;
  ets2: FeatureAvailability;
}

export interface HardwareInterfaceInfo {
  interface: string;
  title: string;
  macos_supported: boolean;
  driver_available: boolean;
  supports_fd?: boolean;
  detected_channels: string[];
  notes: string;
}

export interface ChannelConfig {
  listen_only?: boolean;
  id: string;
  enabled: boolean;
  interface: string;
  hardware_channel: string;
  bitrate: number;
  fd: boolean;
  data_bitrate: number;
  protocol_hint: 'can' | 'j1939';
  dbc_ids: string[];
  simulator_profile: 'none' | 'ev_powertrain' | 'j1939_fleet' | 'mixed';
}

export interface ChannelStats {
  id: string;
  status: 'disconnected' | 'connected' | 'error';
  error_message?: string | null;
  bus_warning?: string | null;
  last_tx_error?: string | null;
  bus_load_pct: number;
  fps: number;
  rx_count: number;
  tx_count: number;
  tx_attempt_count?: number;
  tx_failed_count?: number;
  error_count: number;
}

export interface EngineStatusSnapshot {
  running: boolean;
  recording: boolean;
  recording_file?: string | null;
  recording_frames?: number;
  recording_written?: number;
  recording_dropped?: number;
  recording_error?: string | null;
  stream_dropped?: number;
  replaying: boolean;
  replay_file?: string | null;
  replay_progress?: string;
  replay_error?: string | null;
  channels: Record<string, ChannelStats>;
  platform_capabilities?: PlatformCapabilities;
}

export interface DecodedSignalValue {
  raw: number | string;
  value: number | string;
  unit: string;
  label?: string | null;
  spn?: number | null;
}

export interface J1939FrameInfo {
  priority: number;
  edp: number;
  dp: number;
  pf: number;
  ps: number;
  pdu_format: 'PDU1' | 'PDU2';
  pgn: number;
  pgn_hex: string;
  pgn_label: string;
  sa: number;
  sa_hex: string;
  da: number;
  da_hex: string;
  is_tp_control: boolean;
  is_tp_data: boolean;
  is_tp_reassembled: boolean;
  tp_protocol?: 'BAM' | 'RTS/CTS' | null;
  tp_total_bytes?: number | null;
  tp_packets?: number | null;
}

export interface CanFrameRecord {
  seq: number;
  timestamp: number;
  rel_time: number;
  dt: number;
  channel: string;
  direction: 'Rx' | 'Tx';
  arbitration_id: number;
  id_hex: string;
  frame_type: 'Std' | 'Ext' | 'FD Std' | 'FD Ext' | 'RTR' | 'ERR';
  is_extended: boolean;
  is_fd: boolean;
  is_remote: boolean;
  is_error: boolean;
  dlc: number;
  data_hex: string;
  data_ascii: string;
  message_name?: string | null;
  sender?: string | null;
  signals: Record<string, DecodedSignalValue>;
  j1939?: J1939FrameInfo | null;
}

export interface DbcSummary {
  dbc_id: string;
  filename: string;
  version: string;
  node_count: number;
  message_count: number;
  signal_count: number;
  comment: string;
}

export interface DbcSignalSchema {
  name: string;
  start_bit: number;
  length: number;
  byte_order: 'little_endian' | 'big_endian';
  value_type: 'unsigned' | 'signed' | 'float';
  scale: number;
  offset: number;
  minimum: number | null;
  maximum: number | null;
  unit: string;
  receivers: string[];
  is_multiplexer: boolean;
  multiplexer_ids: number[] | null;
  multiplexer_signal: string | null;
  spn: number | null;
  choices: Record<number, string> | null;
  comment: string;
}

export interface BitCellOccupant {
  signal: string;
  color: string;
  is_msb: boolean;
  is_lsb: boolean;
  mux?: string | null;
}

export interface BitMatrixData {
  num_bytes: number;
  total_bytes: number;
  cells: BitCellOccupant[][][];
  signals: {
    name: string;
    color: string;
    byte_order: string;
    start_bit: number;
    length: number;
    msb: number;
    lsb: number;
    bits: number[];
    mux?: string | null;
  }[];
}

export interface DbcMessageSchema {
  frame_id: number;
  id_hex: string;
  name: string;
  dlc: number;
  is_extended: boolean;
  is_fd: boolean;
  protocol: string;
  pgn: number | null;
  pgn_hex: string | null;
  senders: string[];
  cycle_time: number | null;
  comment: string;
  attributes: Record<string, string>;
  signals: DbcSignalSchema[];
  bit_matrix: BitMatrixData;
}

export interface DbcDetail {
  dbc_id: string;
  filename: string;
  version: string;
  comment: string;
  attributes: Record<string, string>;
  nodes: { name: string; comment: string; attributes: Record<string, string> }[];
  value_tables: { name: string; choices: Record<number, string> }[];
  messages: DbcMessageSchema[];
}

export interface DbcSignalDiscoveryExcludedCounts {
  tx: number;
  wrong_format: number;
  synthetic_or_invalid: number;
  mismatched_length: number;
}

export interface DiscoveredSignalCandidate {
  id: string;
  suggested_name: string;
  start_bit: number;
  length: number;
  end_bit: number;
  byte_span: number[];
  spans_multiple_bytes: boolean;
  sample_count: number;
  transition_count: number;
  unique_value_count: number;
  min_raw_le: number;
  max_raw_le: number;
  changing_bit_indices: number[];
  evidence_summary: string;
  default_draft: DbcSignalSchema;
}

export interface DbcSignalDiscoveryResponse {
  dbc_id: string;
  frame_id: number;
  id_hex: string;
  message_name: string;
  channel: string;
  is_extended: boolean;
  is_fd: boolean;
  expected_dlc: number;
  status: 'ok' | 'insufficient_data' | 'no_changes' | 'fully_covered';
  message: string;
  max_samples: number;
  min_samples: number;
  matched_rx_total: number;
  sample_count: number;
  excluded_counts: DbcSignalDiscoveryExcludedCounts;
  total_bits: number;
  covered_bit_count: number;
  unassigned_bit_count: number;
  changing_unassigned_bit_count: number;
  is_multiplexed: boolean;
  warnings: string[];
  candidates: DiscoveredSignalCandidate[];
}

export interface TransmitMessagePayload {
  name?: string;
  channel: string;
  arbitration_id: number;
  is_extended?: boolean;
  is_fd?: boolean;
  periodic: boolean;
  period_ms: number;
  mode: 'raw' | 'signals';
  data_hex?: string;
  dbc_id?: string;
  signal_values?: Record<string, number | string>;
}

/** Mirrors TransmitConfirmation in backend/macvector/models.py. */
export interface TransmitConfirmation {
  confirmation_token: string;
  expires_in_s: number;
}

export interface TransmitMessageDefinition {
  id: string;
  name: string;
  channel: string;
  arbitration_id: number;
  id_hex?: string;
  message_name?: string | null;
  is_extended?: boolean;
  is_fd?: boolean;
  periodic: boolean;
  period_ms: number;
  mode: 'raw' | 'signals';
  data_hex?: string;
  dbc_id?: string | null;
  signal_values?: Record<string, number | string>;
}

export interface TransmitJobInfo {
  job_id: string;
  channel: string;
  arbitration_id: number;
  id_hex: string;
  message_name?: string | null;
  is_extended: boolean;
  is_fd: boolean;
  periodic: boolean;
  period_ms: number;
  data_hex: string;
  active: boolean;
  sent_count: number;
  attempt_count?: number;
  failed_count?: number;
  last_error?: string | null;
}

export interface SignalSamplePoint {
  t: number;
  v: number;
}

export type RecordingTriggerOperator = '>' | '<';
export type RecordingLogFormat = 'asc' | 'blf' | 'csv';

export interface RecordingTriggerConfig {
  enabled: boolean;
  key: string;
  op: RecordingTriggerOperator;
  threshold: number;
  format: RecordingLogFormat;
}

export interface RecordingTriggerState extends RecordingTriggerConfig {
  fired: boolean;
  error: string | null;
}

export interface LogFileMetadata {
  filename: string;
  format: string;
  size_bytes: number;
  modified_at: number;
}

export interface LogCompareSeries {
  key: string;
  unit: string;
  points: SignalSamplePoint[];
}

export interface LogCompareEntry {
  filename: string;
  series: LogCompareSeries[];
  truncated: boolean;
  /** Only for .trc and .log files. */
  reading?: RecordingReadReport;
}

export interface LogCompareRequest {
  files: [string, string];
}

export interface LogCompareResponse {
  logs: LogCompareEntry[];
}

export interface TrafficAnalysisRequest {
  filename: string;
  channel?: string | null;
  bitrate?: number | null;
  bucket_count?: number;
  max_frames?: number;
  max_anomalies?: number;
  /** Allowed delay over the DBC cycle time, 0 to 1000 percent. Default 20. */
  cycle_tolerance_pct?: number;
}

export interface TrafficChannelShare {
  channel: string;
  frame_count: number;
  share_pct: number;
}

/** What could not be read from the file. `truncated` is also true in these cases. */
export interface RecordingReadReport {
  /** The file is cut off or still being written. */
  incomplete: boolean;
  incomplete_reason: string | null;
  /** Damaged lines of a text file. Comments, headers and events do not count. */
  skipped_line_count: number;
  first_skipped_line: number | null;
  /** ASC times are relative to the previous event and not converted, so all times in the result are wrong. */
  relative_times: boolean;
  /** Changes of the ASC trigger block between two frames. Nothing was recorded in between. */
  recording_pause_count: number;
  /** Only for imported .trc and .log files. */
  source?: RecordingSource;
}

/** Facts about an imported PEAK TRC or candump file. */
export interface RecordingSource {
  /** For example "TRC 2.1" or "candump log". */
  layout: string;
  /** What the times count from: the start of the recording, or 1 January 1970 UTC. */
  time_base: 'recording_start' | 'epoch';
  /** Local time in the TRC header. The file does not name the time zone. */
  recording_start: string | null;
  /** App channel to the name in the file. null if the file does not name a channel. */
  channel_names: Record<string, string | null>;
  /** Frames without Rx or Tx in the file. They are returned as Rx. */
  undirected_frame_count: number;
  /** Status and event lines. */
  other_line_count: number;
  /** CAN XL and long J1939 frames. `truncated` is also true. */
  unsupported_frame_count: number;
  /** Lines that say that frames were lost during the recording. `truncated` is also true. */
  loss_report_count: number;
  /** Texts for the user. They do not make the result incomplete. */
  notes: string[];
}

export interface ReplayStartResponse {
  active: boolean;
  filename: string;
  total_frames: number;
  /** Frames that the replay leaves out, for example because lines are damaged. */
  warning: string | null;
}

export interface TrafficSummary {
  filename: string;
  channel_filter: string | null;
  bitrate: number | null;
  duration_s: number;
  total_frames: number;
  rx_frames: number;
  tx_frames: number;
  error_frames: number;
  remote_frames: number;
  fd_frames: number;
  unique_ids: number;
  avg_fps: number;
  peak_1s_fps: number;
  estimated_bus_load_pct: number | null;
  peak_bucket_bus_load_pct: number | null;
  truncated: boolean;
  /** The frame limit stopped the reading. `truncated` is also true for other limits. */
  frame_limit_reached: boolean;
  truncation_reason: string | null;
  reading: RecordingReadReport;
  channels_seen: TrafficChannelShare[];
}

export interface TrafficTimelineBucket {
  start_rel_s: number;
  end_rel_s: number;
  frame_count: number;
  fps: number;
  error_count: number;
  unique_ids: number;
  estimated_bus_load_pct: number | null;
}

export interface TrafficIdStat {
  channel: string;
  arbitration_id: number;
  id_hex: string;
  is_extended: boolean;
  direction: 'Rx' | 'Tx';
  dbc_message_name: string | null;
  frame_count: number;
  share_pct: number;
  avg_hz: number;
  min_dlc: number;
  max_dlc: number;
  dlc_varied: boolean;
  changing_byte_count: number;
  min_interval_ms: number | null;
  mean_interval_ms: number | null;
  p95_interval_ms: number | null;
  max_interval_ms: number | null;
  interval_variation_ms: number | null;
  anomaly_flags: string[];
}

export type TrafficAnomalyType =
  | 'burst_window'
  | 'error_cluster'
  | 'interval_gap'
  | 'dlc_change';

export interface TrafficAnomaly {
  type: TrafficAnomalyType;
  timestamp: number;
  relative_time: number;
  channel: string;
  arbitration_id: number | null;
  id_hex: string | null;
  summary: string;
  details: string;
}

export type CycleCheckResult = 'late' | 'missing' | 'not_checked' | 'within_limits';

export type CycleCheckReason =
  | 'never_seen'
  | 'no_cycle_time'
  | 'event_message'
  | 'too_few_frames'
  | 'time_jumps_back'
  | 'sent_only'
  | 'seen_with_other_id'
  | 'channel_not_recorded'
  | 'recording_not_fully_read'
  | 'recording_incomplete'
  | 'lines_skipped'
  | 'relative_times'
  | 'split_by_pauses';

/** The end of a late interval. It started `interval_ms` before `timestamp`. */
export interface CycleCheckMoment {
  timestamp: number;
  relative_time: number;
  interval_ms: number;
}

/** One received DBC message (J1939: one per source address), or one that was not received. */
export interface CycleCheckMessage {
  channel: string;
  message_name: string;
  dbc_filename: string | null;
  arbitration_id: number;
  id_hex: string;
  is_extended: boolean;
  /** Only for J1939 messages. */
  pgn: number | null;
  source_address: number | null;
  destination_address: number | null;
  expected_ms: number | null;
  /** The message has no value of its own; the DBC file default was used. */
  expected_is_dbc_default: boolean;
  limit_ms: number | null;
  frame_count: number;
  median_interval_ms: number | null;
  longest_interval_ms: number | null;
  /** Null when the message was not checked. */
  late_interval_count: number | null;
  first_late: CycleCheckMoment | null;
  worst_late: CycleCheckMoment | null;
  /**
   * Set when the message stopped while its channel went on. Counted as one late interval.
   * With recording pauses, each part of the recording can add one, and this is the longest.
   */
  silent_at_end_ms: number | null;
  result: CycleCheckResult;
  reason: CycleCheckReason | null;
  reason_text: string | null;
}

export interface CycleCheck {
  tolerance_pct: number;
  note: string;
  dbc_loaded: boolean;
  /** Some received messages are not in the list. */
  stream_limit_reached: boolean;
  /** Frames are missing in the file, so a late interval can be a lost frame and not a late message. */
  late_uncertain: boolean;
  counts: Record<CycleCheckResult, number>;
  channels: { channel: string; dbc_message_count: number; dbc_messages_received: number }[];
  /** Late first (worst first), then missing, not checked and within limits. */
  messages: CycleCheckMessage[];
}

export interface TrafficAnalysisResponse {
  summary: TrafficSummary;
  timeline: TrafficTimelineBucket[];
  id_stats: TrafficIdStat[];
  anomalies: TrafficAnomaly[];
  cycle_check: CycleCheck;
}

export interface J1939DiagnosticsRequest {
  filename: string;
  channel?: string | null;
  max_frames?: number;
  max_timeline_events?: number;
  max_faults?: number;
}

export interface J1939NameFields {
  identity_number: number;
  manufacturer_code: number;
  ecu_instance: number;
  function_instance: number;
  function: number;
  reserved: number;
  vehicle_system: number;
  vehicle_system_instance: number;
  industry_group: number;
  arbitrary_address_capable: boolean;
}

export interface J1939Name extends J1939NameFields {
  name_hex: string;
  raw_hex: string;
}

export interface J1939NameHistoryEntry {
  name_hex: string;
  raw_hex: string;
  first_seen: number;
  last_seen: number;
  first_rel_s: number;
  last_rel_s: number;
  claim_count: number;
  cannot_claim: boolean;
  fields: J1939NameFields;
}

export type J1939LampState = 'off' | 'on' | 'reserved' | 'not_available';
export type J1939LampFlash = 'slow' | 'fast' | 'reserved' | 'not_available';
export type J1939LampName = 'protect' | 'amber_warning' | 'red_stop' | 'malfunction_indicator';
export type J1939Lamps = Record<J1939LampName, J1939LampState> &
  Record<`${J1939LampName}_flash`, J1939LampFlash>;

export interface J1939ControlUnit {
  channel: string;
  source_address: number;
  sa_hex: string;
  first_seen: number;
  last_seen: number;
  first_rel_s: number;
  last_rel_s: number;
  frame_count: number;
  dm1_seen: boolean;
  dm1_count: number;
  valid_dm1_count: number;
  dm2_seen: boolean;
  dm2_count: number;
  valid_dm2_count: number;
  /** DM1 faults not seen to clear. They are not proven to be active at the end of the log. */
  active_fault_count: number;
  cleared_fault_count: number;
  previously_active_fault_count: number;
  /**
   * Multi-packet messages announced by this unit that never completed in the log. The same RTS
   * repeated before any data packet counts as one message.
   */
  incomplete_transfers: number;
  /**
   * Transfers still open when reading stopped at the frame limit. The rest may be in the unread
   * part, so they are not in incomplete_transfers. Always 0 when the whole log was read.
   */
  transfers_open_at_frame_limit: number;
  /**
   * TP.DT packets sent by this unit that belong to no open transfer: the announcement is missing
   * or too short, or the transfer had already completed, timed out or been aborted. They are never
   * decoded, and their message type is unknown. A harmless repeat is counted too. Packets that
   * follow a rejected announcement are not counted here, that transfer is in incomplete_transfers.
   */
  data_packets_without_transfer: number;
  malformed_messages: number;
  /** Address claims shorter than 8 bytes. They are also in malformed_messages. */
  unreadable_address_claims: number;
  /** At least once, a DM1 fault of this unit was not listed in `faults` because the fault limit was reached. */
  dm1_faults_left_out: boolean;
  /** The same for DM2. */
  dm2_faults_left_out: boolean;
  identity_known: boolean;
  cannot_claim: boolean;
  has_address_conflict: boolean;
  current_name: J1939Name | null;
  name_history: J1939NameHistoryEntry[];
}

export interface J1939Fault {
  channel: string;
  source_address: number;
  sa_hex: string;
  dm_type: 'DM1' | 'DM2';
  spn: number | null;
  spn_name: string | null;
  spn_ambiguous: boolean;
  conversion_method: number;
  fmi: number;
  raw_dtc_hex: string;
  first_seen: number;
  last_seen: number;
  first_rel_s: number;
  last_rel_s: number;
  message_count: number;
  occurrence_count: number | null;
  occurrence_changes: { timestamp: number; rel_s: number; occurrence_count: number }[];
  state: 'last_seen' | 'cleared' | 'snapshot';
  cleared_at: number | null;
  cleared_rel_s: number | null;
  lamps: J1939Lamps;
  first_seen_name: J1939Name | null;
  device_name_hex: string | null;
}

interface J1939TimelineEventBase {
  channel: string;
  source_address: number;
  sa_hex: string;
  start_time: number;
  end_time: number | null;
  last_seen: number;
  start_rel_s: number;
  end_rel_s: number | null;
  last_seen_rel_s: number;
}

export interface J1939FaultTimelineEvent extends J1939TimelineEventBase {
  kind: 'fault_interval' | 'dm2_snapshot';
  state: 'last_seen' | 'cleared' | 'snapshot';
  dm_type: 'DM1' | 'DM2';
  spn: number | null;
  spn_name: string | null;
  spn_ambiguous: boolean;
  fmi: number;
  raw_dtc_hex: string;
  message_count: number;
  occurrence_count: number | null;
  first_seen_name_hex: string | null;
}

export interface J1939AddressTimelineEvent extends J1939TimelineEventBase {
  kind: 'address_claimed' | 'address_changed' | 'address_conflict' | 'cannot_claim';
  state: 'claimed' | 'changed' | 'conflict' | 'cannot_claim';
  name_hex: string;
  previous_source_address: number | null;
}

export type J1939TimelineEvent = J1939FaultTimelineEvent | J1939AddressTimelineEvent;

export interface J1939MalformedMessage {
  channel: string;
  source_address: number;
  sa_hex: string;
  timestamp: number;
  rel_s: number;
  pgn: number;
  message_type: string;
  length: number;
  raw_hex: string;
  reason: string;
}

export interface J1939DiagnosticsSummary {
  filename: string;
  channel_filter: string | null;
  duration_s: number;
  first_timestamp: number | null;
  last_timestamp: number | null;
  total_frames: number;
  j1939_frames: number;
  ignored_standard_frames: number;
  error_frames: number;
  remote_frames: number;
  control_unit_count: number;
  dm1_message_count: number;
  valid_dm1_message_count: number;
  dm2_message_count: number;
  valid_dm2_message_count: number;
  acl_message_count: number;
  fault_count: number;
  incomplete_transfer_count: number;
  malformed_message_count: number;
  channels_seen: string[];
  truncated: boolean;
  /** The frame limit stopped the reading. `truncated` is also true for other limits. */
  frame_limit_reached: boolean;
  truncation_reason: string | null;
  reading: RecordingReadReport;
}

export interface J1939DiagnosticsResponse {
  summary: J1939DiagnosticsSummary;
  control_units: J1939ControlUnit[];
  faults: J1939Fault[];
  timeline: J1939TimelineEvent[];
  malformed_messages: J1939MalformedMessage[];
}

export type UdsRecordStatus =
  | 'decoded'
  | 'negative_response'
  | 'unsupported'
  | 'malformed'
  | 'incomplete';

export type UdsRecordType = 'request' | 'positive_response' | 'negative_response' | 'error';

export type UdsIsoTpType =
  | 'single_frame'
  | 'multi_frame'
  | 'first_frame'
  | 'consecutive_frame'
  | 'flow_control'
  | 'unknown';

export interface UdsLogInspectRequest {
  filename: string;
  channel: string;
  request_id: number;
  response_id: number;
  is_extended: boolean;
  max_frames?: number;
  max_records?: number;
}

export interface UdsLogRecord {
  index: number;
  timestamp: number;
  end_timestamp: number;
  relative_time: number;
  channel: string;
  direction: string;
  role: 'request' | 'response';
  arbitration_id: number;
  id_hex: string;
  is_extended: boolean;
  isotp_type: UdsIsoTpType;
  frame_count: number;
  status: UdsRecordStatus;
  record_type: UdsRecordType;
  service_id: number | null;
  service_hex: string | null;
  service_name: string | null;
  response_sid: number | null;
  subfunction: number | null;
  subfunction_name: string | null;
  did: number | null;
  did_hex: string | null;
  did_name: string | null;
  dids: string[];
  nrc: number | null;
  nrc_hex: string | null;
  nrc_name: string | null;
  summary: string;
  issue: string | null;
  payload_length: number;
  payload_hex: string;
  payload_truncated: boolean;
}

export interface UdsLogSummary {
  scanned_frames: number;
  matched_frames: number;
  ignored_channel_frames: number;
  ignored_other_id_frames: number;
  skipped_non_classic_frames: number;
  skipped_error_or_remote_frames: number;
  flow_control_frames: number;
  total_records: number;
  decoded_count: number;
  negative_response_count: number;
  unsupported_count: number;
  malformed_count: number;
  incomplete_count: number;
}

export interface UdsLogInspectResponse {
  filename: string;
  channel: string;
  request_id: number;
  request_id_hex: string;
  response_id: number;
  response_id_hex: string;
  is_extended: boolean;
  truncated: boolean;
  truncation_reason: string | null;
  /** Only for .trc and .log files. */
  reading?: RecordingReadReport;
  limits: {
    max_frames: number;
    max_records: number;
  };
  summary: UdsLogSummary;
  records: UdsLogRecord[];
}

export interface PdfReportRequest {
  filename: string;
  title?: string | null;
  notes?: string | null;
  channel?: string | null;
  bitrate?: number | null;
  include_timeline?: boolean;
  include_top_ids?: boolean;
  include_anomalies?: boolean;
  max_frames?: number;
}
export interface VssTreeNode {
  path: string;
  name: string;
  type: 'branch' | 'sensor' | 'actuator' | 'attribute';
  datatype: string | null;
  min?: number | null;
  max?: number | null;
  unit: string | null;
  description: string;
  children: VssTreeNode[];
}

// Fields used by the read-only tree from GET /api/vss/model.
export interface VssCatalogSnapshot {
  loaded: boolean;
  version: string | null;
  signal_count: number;
  roots: VssTreeNode[];
}

export interface AutomationScriptSummary {
  name: string;
  size_bytes: number;
  updated_at: number;
}

export interface AutomationScriptTemplate {
  name: string;
  title: string;
  description: string;
  code: string;
}

export interface AutomationScriptDetail {
  name: string;
  code: string;
  size_bytes: number;
  updated_at: number;
}

export interface AutomationScriptListResponse {
  scripts: AutomationScriptSummary[];
  templates: AutomationScriptTemplate[];
}

export interface ScriptDiagnostic {
  line: number;
  col: number;
  kind: 'syntax' | 'policy';
  message: string;
}

export interface ScriptValidateResponse {
  valid: boolean;
  errors: ScriptDiagnostic[];
}

export type ScriptRunStatus =
  | 'ok'
  | 'syntax_error'
  | 'policy_error'
  | 'runtime_error'
  | 'timeout';

export interface ScriptMetric {
  name: string;
  value: number | string;
  unit: string;
}

export interface ScriptAlert {
  severity: 'info' | 'warn' | 'error';
  message: string;
}

export interface ScriptRunResponse {
  status: ScriptRunStatus;
  duration_ms: number;
  stdout: string;
  truncated: boolean;
  metrics: ScriptMetric[];
  alerts: ScriptAlert[];
  error: string | null;
  error_line: number | null;
  diagnostics: ScriptDiagnostic[];
}

export type Ets2ReceiverState = 'stopped' | 'waiting' | 'live' | 'paused' | 'disconnected' | 'error';

export interface Ets2SignalReading {
  path: string;            // "Vehicle.Speed" | "Vehicle.Powertrain.CombustionEngine.Speed"
  value: number | null;    // null when missing/unavailable — NEVER coerce to 0
  raw_mps?: number | null; // present on Vehicle.Speed
  unit: string;            // "km/h" | "rpm"
  available: boolean;
}

export interface Ets2HistorySample {
  sequence: number;
  segment_id: number;
  paused: boolean;
  paused_simulation_us: number;
  sample_interval_ms: number | null;
  timer_restart: boolean;
  is_fixture_data: boolean;
  received_monotonic_s: number;
  speed_kmh: number | null;
  speed_mps: number | null;
  rpm: number | null;
}

export interface Ets2TelemetryStatus {
  running: boolean;
  state: Ets2ReceiverState;
  socket_path: string;
  is_fixture_data: boolean;
  source: string | null;
  sequence: number | null;
  segment_id: number;
  paused: boolean;
  paused_simulation_us: number | null;
  sample_interval_ms: number | null;
  sample_count: number;
  dropped_count: number;
  last_received_age_ms: number | null;
  signals: {
    'Vehicle.Speed': Ets2SignalReading;
    'Vehicle.Powertrain.CombustionEngine.Speed': Ets2SignalReading;
  };
  history: Ets2HistorySample[];
  error: string | null;
}

export interface RecordingReviewSignalInfo {
  key: string;
  channel: string;
  message_name: string;
  signal_name: string;
  unit: string;
  arbitration_id: number;
  id_hex: string;
  source_label: string;
  is_extended: boolean;
  spn: number | null;
}

export interface RecordingReviewLimits {
  max_trace_window: number;
  max_signal_buckets: number;
  max_signals_selected: number;
  max_signal_catalog: number;
  max_scan_frames: number;
  max_cursor_backscan?: number;
}

export interface RecordingReviewCursorValue {
  value: number | string | null;
  unit: string;
  timestamp: number | null;
  rel_time: number | null;
  seq: number | null;
  status: 'ok' | 'not_found' | 'not_in_scan_limit' | 'unknown_signal';
}

export interface RecordingReviewSummary {
  filename: string;
  format: 'asc' | 'blf' | 'csv' | 'trc' | 'log';
  /** Only for .trc and .log files. */
  reading?: RecordingReadReport;
  size_bytes: number;
  frame_count: number;
  start_time: number | null;
  end_time: number | null;
  duration_s: number;
  channels: string[];
  has_out_of_order: boolean;
  has_dbc_match: boolean;
  signals: RecordingReviewSignalInfo[];
  signals_truncated: boolean;
  truncated: boolean;
  empty: boolean;
  limits: RecordingReviewLimits;
}

export interface RecordingReviewFramesResponse {
  filename: string;
  time_s: number;
  total_frames: number;
  window_start_index: number;
  window_end_index: number;
  window_start_time_s: number;
  window_end_time_s: number;
  frames: CanFrameRecord[];
  limit: number;
  truncated: boolean;
  cursor_values: Record<string, RecordingReviewCursorValue>;
  cancelled?: boolean;
}

export interface RecordingReviewPoint {
  t: number;
  v: number;
}

export interface RecordingReviewSeries {
  key: string;
  channel: string;
  message_name: string;
  signal_name: string;
  id_hex: string;
  source_label: string;
  unit: string;
  raw_point_count: number;
  returned_point_count: number;
  downsampled: boolean;
  min_value: number | null;
  max_value: number | null;
  points: RecordingReviewPoint[];
}

export interface RecordingReviewSignalsResponse {
  filename: string;
  start_s: number;
  end_s: number;
  buckets: number;
  series: RecordingReviewSeries[];
  truncated: boolean;
  scan_truncated: boolean;
  missing_signals: string[];
  cancelled?: boolean;
}
