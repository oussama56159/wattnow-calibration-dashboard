export type Phase = 'A' | 'B' | 'C';

export type CalibrationMode =
  | 'Validate Calibration'
  | 'U/I Calibration'
  | 'Phase Calibration'
  | 'Power Calibration';

export type ConnectionState = 'live' | 'sticky' | 'stale';

export type CosPhiMode = 'Detecting' | 'Normal' | 'Phase only';

export type BrokerConnectionState = 'Disconnected' | 'Connecting' | 'Connected' | 'Reconnecting' | 'Error';

export type CtGroup = '10A CTs' | '1000A CTs';

export type RelayState = 'ON' | 'OFF';

export type SafetyStatus = 'ready' | 'warning' | 'blocked';

export type MeasurementKey = 'rssi' | 'frequency' | 'voltage' | 'current' | 'activePower' | 'apparentPower' | 'reactivePower' | 'powerFactor';

export type CommandStage = 'idle' | 'command_sent' | 'device_ack' | 'calibration_completed' | 'validated' | 'timeout' | 'failed';

export type CalibrationState =
  | 'idle'
  | 'waiting_for_baseline'
  | 'baseline_ready'
  | 'validating'
  | 'ready_for_calibration'
  | 'running'
  | 'complete'
  | 'error'
  | 'timeout'
  | 'locked';

export interface BrokerProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  protocol: 'ws' | 'wss' | 'mqtts';
  username?: string;
}

export interface TelemetryReading {
  key: string;
  label: string;
  value: number;
  unit: string;
  precision: number;
  state: ConnectionState;
  updatedAt: number;
  everReceived?: boolean;
}

export interface PhaseTelemetry {
  phase: Phase;
  current: TelemetryReading;
  voltage: TelemetryReading;
  activePower: TelemetryReading;
  apparentPower: TelemetryReading;
  reactivePower: TelemetryReading;
  powerFactor: TelemetryReading;
}

export interface MeasurementStatus {
  key: MeasurementKey;
  label: string;
  status: SafetyStatus;
  message: string;
}

export interface DeviceSnapshot {
  sn: string;
  name: string;
  isActive: boolean;
  lastSeenAt: number;
  connectionState: ConnectionState;
  calibrationState: CalibrationState;
  activeCalibration?: CalibrationMode;
  lastCompletedCalibration?: CalibrationMode;
  uiCalibrationDone: boolean;
  commandStage: CommandStage;
  safetyStatus: SafetyStatus;
  safetyReasons: string[];
  stableFrameCount: number;
  ctRatio: string;
  ctGroup: CtGroup;
  relayState: RelayState;
  diagReceived: boolean;
  baselineCaptured: boolean;
  cosPhiMode: CosPhiMode;
  cosPhiValue: number;
  cosPhiStableCandidate?: CosPhiMode;
  cosPhiStableReads: number;
  rssi: TelemetryReading;
  frequency: TelemetryReading;
  phases: PhaseTelemetry[];
}

export interface CalibrationDeviceResult {
  sn: string;
  status: CommandStage;
  reason?: string;
}

export interface CalibrationSessionLog {
  id: number;
  mode: CalibrationMode | 'Reset NVM' | 'Validate Calibration' | 'Relay' | 'CT selection' | 'Sending interval' | 'Emergency Stop';
  sns: string[];
  ctGroup: CtGroup;
  ctRatio: string;
  startedAt: number;
  completedAt?: number;
  initialMeasurements: Record<string, DeviceSnapshot>;
  finalMeasurements?: Record<string, DeviceSnapshot>;
  results: CalibrationDeviceResult[];
}

export interface CommandEvent {
  id: number;
  label: string;
  sn: string;
  createdAt: number;
}

export interface DataFrameEntry {
  text: string;
  receivedAt: number;
}
