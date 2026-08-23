import { Injectable, computed, inject, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { injectCalibrationConfig } from '../core/dashboard-config';
import { MAX_ACTIVE_SNS, SUPPORTED_SN_FAMILIES, normalizeSn, snFormatError, snFromTopic } from '../core/sn-rules';
import {
  BrokerConnectionState,
  CalibrationMode,
  CommandEvent,
  ConnectionState,
  DataFrameEntry,
  DeviceSnapshot,
  MeasurementStatus,
  Phase,
  PhaseTelemetry,
  RelayState,
  SafetyStatus,
  TelemetryReading,
} from '../core/telemetry.model';
import { calibrationCompleteFor } from '../domain/calibration-gates';
import { averageCosPhi, detectCosPhiMode } from '../domain/mode-detection';
import {
  hardCurrentWarningFor as hardCurrentWarning,
  measurementStatusesFor as measurementStatuses,
  measurementsGreenFor as measurementsGreen,
  safetyReasonsFor as safetyReasons,
  safetyStatusFor as safetyStatus,
} from '../domain/safety-ranges';
import { REQUIRED_STABLE_FRAMES, withStabilityState } from '../domain/stability';
import { MqttIncomingMessage, MqttService } from '../transport/mqtt.service';

const LIVE_GRACE_MS = 1400;
const STICKY_GRACE_MS = 5000;
const DEFAULT_SENDING_INTERVAL_SECONDS = 10;
const PHASES: Phase[] = ['A', 'B', 'C'];
const MAX_DATA_FRAMES_PER_SN = 2000;

const DIAG_ADE_GAIN_KEYS = [
  'Avgain',
  'Bvgain',
  'Cvgain',
  'Aigain',
  'Bigain',
  'Cigain',
  'A_Phase_gain',
  'B_Phase_gain',
  'C_Phase_gain',
  'Apgain',
  'Bpgain',
  'Cpgain',
];

@Injectable({ providedIn: 'root' })
export class TelemetryService {
  private readonly config = injectCalibrationConfig();
  private readonly mqtt = inject(MqttService);
  private freshnessTimer: number | undefined;
  private readonly subscriptions = new Subscription();
  private readonly selectedSnState = signal('');
  private readonly commandIdState = signal(0);
  private readonly commandLogState = signal<CommandEvent[]>([]);
  private readonly devicesState = signal<DeviceSnapshot[]>([]);
  private readonly sendingIntervalSecondsState = signal(DEFAULT_SENDING_INTERVAL_SECONDS);
  private readonly rawMessagesBySn = new Map<string, unknown>();
  private readonly baselinesBySn = new Map<string, Record<string, number>>();
  private readonly dataFramesBySn = new Map<string, DataFrameEntry[]>();

  readonly selectedSn = this.selectedSnState.asReadonly();
  readonly devices = this.devicesState.asReadonly();
  readonly commandLog = this.commandLogState.asReadonly();
  readonly brokerProfiles = this.mqtt.brokerProfiles;
  readonly brokerConnection = this.mqtt.connectionStateSignal;
  readonly selectedBrokerId = this.mqtt.selectedBrokerId;
  readonly sendingIntervalSeconds = this.sendingIntervalSecondsState.asReadonly();
  readonly stickyGraceMs = computed(() => this.stickyGraceFor(this.sendingIntervalSecondsState()));
  readonly supportedSnFamilies = SUPPORTED_SN_FAMILIES;

  readonly allBaselinesCaptured = computed(() => this.devicesState().every((device) => device.baselineCaptured));

  readonly selectedBroker = computed(() => this.mqtt.selectedBroker());

  readonly selectedDevice = computed(() => {
    const sn = this.selectedSnState();
    const found = this.devicesState().find((device) => device.sn === sn);
    return found ?? this.devicesState()[0] ?? this.createEmptyDevice('', 'No active SN', 0);
  });

  constructor() {
    this.subscriptions.add(this.mqtt.messages$.subscribe((message) => this.handleMqttMessage(message)));
    this.subscriptions.add(
      this.mqtt.errors$.subscribe((error) => this.recordCommand(`MQTT error: ${error.message}`, 'broker')),
    );
    this.devicesState().forEach((device) => void this.mqtt.subscribeToDevice(device.sn));
    this.freshnessTimer = window.setInterval(() => this.refreshConnectionStates(), 1000);
  }

  selectDevice(sn: string): void {
    this.selectedSnState.set(sn);
  }

  validateSerialNumber(sn: string): string | undefined {
    const normalized = normalizeSn(sn);
    const formatError = snFormatError(normalized);
    if (formatError) {
      return formatError;
    }

    if (this.devicesState().some((device) => device.sn === normalized)) {
      return 'This SN is already active.';
    }

    if (this.devicesState().length >= MAX_ACTIVE_SNS) {
      return `The calibration bench supports up to ${MAX_ACTIVE_SNS} active SNs.`;
    }

    return undefined;
  }

  addSerialNumber(sn: string): string | undefined {
    const error = this.validateSerialNumber(sn);
    if (error) {
      return error;
    }

    const normalized = normalizeSn(sn);
    this.devicesState.update((devices) => [...devices, this.createEmptyDevice(normalized, `Analyzer ${normalized}`, devices.length)]);
    this.selectedSnState.set(normalized);
    void this.mqtt.subscribeToDevice(normalized);
    this.recordCommand('SN validated, data/log topics subscribed', normalized);
    return undefined;
  }

  removeSerialNumber(sn: string): void {
    const remaining = this.devicesState().filter((device) => device.sn !== sn);
    if (!remaining.length) {
      this.devicesState.set([]);
      this.baselinesBySn.delete(sn);
      this.rawMessagesBySn.delete(sn);
      this.dataFramesBySn.delete(sn);
      void this.mqtt.unsubscribeFromDevice(sn);
      if (this.selectedSnState() === sn) {
        this.selectedSnState.set('');
      }
      this.recordCommand('SN removed, data/log topics unsubscribed', sn);
      return;
    }

    this.devicesState.set(remaining);
    this.baselinesBySn.delete(sn);
    this.rawMessagesBySn.delete(sn);
    this.dataFramesBySn.delete(sn);
    void this.mqtt.unsubscribeFromDevice(sn);

    if (this.selectedSnState() === sn) {
      this.selectedSnState.set(remaining[0].sn);
    }

    this.recordCommand('SN removed, data/log topics unsubscribed', sn);
  }

  clearAllSerialNumbers(): void {
    const sns = this.devicesState().map((device) => device.sn);
    if (!sns.length) {
      return;
    }

    this.devicesState.set([]);
    this.selectedSnState.set('');
    sns.forEach((sn) => {
      this.baselinesBySn.delete(sn);
      this.rawMessagesBySn.delete(sn);
      this.dataFramesBySn.delete(sn);
      void this.mqtt.unsubscribeFromDevice(sn);
    });
    this.recordCommand('All SNs removed, data/log topics unsubscribed', 'all');
  }

  selectBroker(brokerId: string): void {
    void this.mqtt.selectBroker(brokerId).then(() => {
      this.recordCommand(`Broker selected: ${this.selectedBroker().name}`, this.activeSnsLabel());
    });
  }

  setBrokerCognitoLogin(username: string, password: string): void {
    this.mqtt.setCognitoLogin(this.selectedBrokerId(), username, password);
  }

  connectBroker(): void {
    void this.mqtt.connect().then(() => {
      this.recordCommand(`Connecting to ${this.selectedBroker().name}`, this.activeSnsLabel());
    });
  }

  disconnectBroker(): void {
    void this.mqtt.disconnect().then(() => {
      this.markAllDevicesStale();
      this.recordCommand(`Disconnected from ${this.selectedBroker().name}`, this.activeSnsLabel());
    });
  }

  activeSns(): string[] {
    return this.devicesState().map((device) => device.sn);
  }

  activeSnsLabel(): string {
    return this.activeSns().join(', ');
  }

  brokerState(): BrokerConnectionState {
    return this.brokerConnection();
  }

  updateAllDevices(mapper: (device: DeviceSnapshot) => DeviceSnapshot): void {
    this.devicesState.update((devices) => devices.map(mapper));
  }

  updateDevice(sn: string, mapper: (device: DeviceSnapshot) => DeviceSnapshot): void {
    this.devicesState.update((devices) => devices.map((device) => (device.sn === sn ? mapper(device) : device)));
  }

  recordCommand(label: string, sn: string): void {
    const nextId = this.commandIdState() + 1;
    this.commandIdState.set(nextId);
    this.commandLogState.update((events) => [{ id: nextId, label, sn, createdAt: Date.now() }, ...events].slice(0, 8));
  }

  setSendingIntervalSeconds(seconds: number): void {
    this.sendingIntervalSecondsState.set(seconds);
  }

  hasFreshTelemetry(device: DeviceSnapshot): boolean {
    return device.connectionState !== 'stale';
  }


  measurementStatusesFor(device: DeviceSnapshot): MeasurementStatus[] {
    return measurementStatuses(device);
  }

  safetyReasonsFor(device: DeviceSnapshot): string[] {
    return safetyReasons(device);
  }

  safetyStatusFor(device: DeviceSnapshot): SafetyStatus {
    return safetyStatus(device);
  }

  requiredStableFrames(): number {
    return REQUIRED_STABLE_FRAMES;
  }

  hardCurrentWarningFor(device: DeviceSnapshot): string {
    return hardCurrentWarning(device);
  }

  measurementsGreenFor(device: DeviceSnapshot, mode: CalibrationMode): boolean {
    return measurementsGreen(device, mode);
  }

  private handleMqttMessage(message: MqttIncomingMessage): void {
    const sn = snFromTopic(message.topic, this.config.mqttTopicRoot);
    if (!sn || !this.devicesState().some((device) => device.sn === sn)) {
      this.recordCommand(`Ignored message for unknown topic: ${message.topic}`, 'broker');
      return;
    }

    const payload = this.parseJson(message.payloadText, sn);
    if (!payload) {
      return;
    }

    if (!this.payloadMatchesTopicSn(payload, sn)) {
      this.recordCommand('Ignored payload with mismatched serial for topic SN', sn);
      return;
    }

    this.rawMessagesBySn.set(sn, payload);

    if (message.topic === this.mqtt.dataTopic(sn)) {
      const frame = this.stringValue(payload['Frame']);
      if (!frame || frame.toLowerCase() === 'data') {
        this.bufferDataFrame(sn, message.payloadText, message.receivedAt);
      }
      this.applyDataMessage(sn, payload, message.receivedAt);
      return;
    }

    if (message.topic === this.mqtt.logTopic(sn)) {
      this.applyLogMessage(sn, payload, message.receivedAt);
      return;
    }

    this.recordCommand(`Ignored unknown topic: ${message.topic}`, sn);
  }

  dataFramesFor(sn: string): DataFrameEntry[] {
    return this.dataFramesBySn.get(sn) ?? [];
  }

  private bufferDataFrame(sn: string, payloadText: string, receivedAt: number): void {
    const frames = this.dataFramesBySn.get(sn) ?? [];
    frames.push({ text: payloadText.trim(), receivedAt });
    if (frames.length > MAX_DATA_FRAMES_PER_SN) {
      frames.splice(0, frames.length - MAX_DATA_FRAMES_PER_SN);
    }
    this.dataFramesBySn.set(sn, frames);
  }

  private applyDataMessage(sn: string, payload: Record<string, unknown>, receivedAt: number): void {
    const frame = this.stringValue(payload['Frame']);
    if (frame && frame.toLowerCase() !== 'data') {
      this.recordCommand(`Ignored non-Data frame: ${frame}`, sn);
      return;
    }

    this.updateDevice(sn, (device) => {
      const state: ConnectionState = 'live';
      const phases = device.phases.map((phase) => this.updatePhaseFromPayload(phase, payload, receivedAt, state));
      const averageCosPhiValue = averageCosPhi(phases);
      const modeState = detectCosPhiMode(device, averageCosPhiValue);
      const nextDevice: DeviceSnapshot = {
        ...device,
        isActive: true,
        lastSeenAt: receivedAt,
        connectionState: state,
        ...modeState,
        rssi: this.updateReading(device.rssi, payload['rssi'], receivedAt, state),
        frequency: this.updateReading(device.frequency, payload['freq'], receivedAt, state),
        relayState: this.relayFromPayload(payload['relay_status_d']) ?? device.relayState,
        phases,
      };

      const withStability = withStabilityState(device, nextDevice);
      const withSafety = this.withSafetyState(withStability);

      if (withSafety.activeCalibration && calibrationCompleteFor(withSafety, withSafety.activeCalibration)) {
        return {
          ...withSafety,
          calibrationState: 'complete',
          commandStage: 'validated',
          activeCalibration: undefined,
          lastCompletedCalibration: withSafety.activeCalibration,
          uiCalibrationDone: withSafety.activeCalibration === 'U/I Calibration' || withSafety.uiCalibrationDone,
        };
      }

      return withSafety;
    });
  }

  private applyLogMessage(sn: string, payload: Record<string, unknown>, receivedAt: number): void {
    const frame = this.stringValue(payload['Frame']);
    if (frame !== 'DiagAde') {
      this.recordCommand(`Ignored non-DiagAde log frame: ${frame || 'unknown'}`, sn);
      return;
    }

    const baseline = this.extractDiagAdeBaseline(payload);
    if (!baseline) {
      this.recordCommand('Malformed DiagAde frame: missing ADE gain values', sn);
      return;
    }

    this.baselinesBySn.set(sn, baseline);
    this.updateDevice(sn, (device) => ({
      ...device,
      isActive: true,
      lastSeenAt: receivedAt,
      connectionState: 'live',
      diagReceived: true,
      baselineCaptured: true,
      calibrationState: 'baseline_ready',
      commandStage: 'device_ack',
      activeCalibration: undefined,
      lastCompletedCalibration: device.lastCompletedCalibration,
      rssi: this.updateReading(device.rssi, payload['rssi'], receivedAt, 'live'),
      relayState: this.relayFromPayload(payload['relay_status_d']) ?? device.relayState,
    }));
    this.recordCommand('DiagAde received, baseline captured', sn);
  }

  private updatePhaseFromPayload(
    phaseTelemetry: PhaseTelemetry,
    payload: Record<string, unknown>,
    receivedAt: number,
    state: ConnectionState,
  ): PhaseTelemetry {
    const phase = phaseTelemetry.phase;
    return {
      phase,
      current: this.updateReading(phaseTelemetry.current, payload[`cur${phase}`], receivedAt, state),
      voltage: this.updateReading(phaseTelemetry.voltage, payload[`vol${phase}`], receivedAt, state),
      activePower: this.updateReading(phaseTelemetry.activePower, payload[`pa${phase}`], receivedAt, state),
      apparentPower: this.updateReading(phaseTelemetry.apparentPower, payload[`pac${phase}`], receivedAt, state),
      reactivePower: this.updateReading(phaseTelemetry.reactivePower, payload[`pre${phase}`], receivedAt, state),
      powerFactor: this.updateReading(phaseTelemetry.powerFactor, payload[`phi${phase}`], receivedAt, state),
    };
  }

  private updateReading(
    current: TelemetryReading,
    rawValue: unknown,
    updatedAt: number,
    state: ConnectionState,
  ): TelemetryReading {
    const value = this.numberValue(rawValue);
    if (value === undefined) {
      return { ...current, state, updatedAt };
    }

    const stableValue = Math.abs(value - current.value) < this.minimumVisibleDelta(current) ? current.value : value;
    return { ...current, value: stableValue, state, updatedAt, everReceived: true };
  }

  private refreshConnectionStates(): void {
    const now = Date.now();
    this.devicesState.update((devices) =>
      devices.map((device) => {
        const state = this.connectionState(device.lastSeenAt, now);
        if (device.connectionState === state) {
          return device;
        }
        return this.withReadingState(device, state, now);
      }),
    );
  }

  private createEmptyDevice(sn: string, name: string, index: number): DeviceSnapshot {
    const now = Date.now() - STICKY_GRACE_MS - 1000 - index;
    const state: ConnectionState = 'stale';
    return {
      sn,
      name,
      isActive: false,
      lastSeenAt: now,
      connectionState: state,
      calibrationState: 'idle',
      activeCalibration: undefined,
      lastCompletedCalibration: undefined,
      uiCalibrationDone: false,
      commandStage: 'idle',
      safetyStatus: 'blocked',
      safetyReasons: ['STALE DATA: no live telemetry received yet'],
      stableFrameCount: 0,
      diagReceived: false,
      baselineCaptured: false,
      relayState: 'OFF',
      ctGroup: '10A CTs',
      ctRatio: 'CT_600A',
      cosPhiMode: 'Detecting',
      cosPhiValue: 0,
      cosPhiStableReads: 0,
      rssi: this.reading('rssi', 'RSSI', 0, 'dB', 0, now, state),
      frequency: this.reading('freq', 'Frequency', 0, 'Hz', 2, now, state),
      phases: PHASES.map((phase) => ({
        phase,
        current: this.reading(`cur${phase}`, `Current ${phase}`, 0, 'A', 2, now, state),
        voltage: this.reading(`vol${phase}`, `Voltage ${phase}`, 0, 'V', 1, now, state),
        activePower: this.reading(`pa${phase}`, `Active power ${phase}`, 0, 'W', 0, now, state),
        apparentPower: this.reading(`pac${phase}`, `Apparent power ${phase}`, 0, 'VA', 0, now, state),
        reactivePower: this.reading(`pre${phase}`, `Reactive power ${phase}`, 0, 'VAR', 1, now, state),
        powerFactor: this.reading(`phi${phase}`, `phi${phase}`, 0, '', 2, now, state),
      })),
    };
  }


  private withSafetyState(device: DeviceSnapshot): DeviceSnapshot {
    const safetyStatus = this.safetyStatusFor(device);
    return {
      ...device,
      safetyStatus,
      safetyReasons: this.safetyReasonsFor(device),
    };
  }

  private payloadMatchesTopicSn(payload: Record<string, unknown>, topicSn: string): boolean {
    const serial = this.stringValue(payload['serial']);
    return !serial || serial.toLowerCase() === topicSn;
  }
  private parseJson(payloadText: string, sn: string): Record<string, unknown> | undefined {
    try {
      const parsed: unknown = JSON.parse(payloadText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      this.recordCommand('Malformed MQTT payload: expected JSON object', sn);
      return undefined;
    } catch {
      this.recordCommand('Malformed MQTT payload: invalid JSON', sn);
      return undefined;
    }
  }

  private extractDiagAdeBaseline(payload: Record<string, unknown>): Record<string, number> | undefined {
    const baseline: Record<string, number> = {};

    for (const key of DIAG_ADE_GAIN_KEYS) {
      const value = this.numberValue(payload[key]);
      if (value === undefined) {
        return undefined;
      }
      baseline[key] = value;
    }

    return baseline;
  }

  private withReadingState(device: DeviceSnapshot, state: ConnectionState, now: number): DeviceSnapshot {
    return {
      ...device,
      isActive: state !== 'stale',
      connectionState: state,
      rssi: { ...device.rssi, state, updatedAt: now },
      frequency: { ...device.frequency, state, updatedAt: now },
      phases: device.phases.map((phase) => ({
        ...phase,
        current: { ...phase.current, state, updatedAt: now },
        voltage: { ...phase.voltage, state, updatedAt: now },
        activePower: { ...phase.activePower, state, updatedAt: now },
        apparentPower: { ...phase.apparentPower, state, updatedAt: now },
        reactivePower: { ...phase.reactivePower, state, updatedAt: now },
        powerFactor: { ...phase.powerFactor, state, updatedAt: now },
      })),
    };
  }

  private markAllDevicesStale(): void {
    const now = Date.now();
    this.devicesState.update((devices) => devices.map((device) => this.withReadingState(device, 'stale', now)));
  }

  private connectionState(lastSeenAt: number, now: number): ConnectionState {
    const age = now - lastSeenAt;
    const liveGrace = this.liveGraceFor(this.sendingIntervalSecondsState());
    if (age <= liveGrace) {
      return 'live';
    }

    return age <= this.stickyGraceFor(this.sendingIntervalSecondsState()) ? 'sticky' : 'stale';
  }

  private liveGraceFor(intervalSeconds: number): number {
    return Math.max(LIVE_GRACE_MS, intervalSeconds * 1000 + 400);
  }

  private stickyGraceFor(intervalSeconds: number): number {
    return this.liveGraceFor(intervalSeconds) + Math.max(STICKY_GRACE_MS - LIVE_GRACE_MS, intervalSeconds * 2000);
  }

  private reading(
    key: string,
    label: string,
    value: number,
    unit: string,
    precision: number,
    updatedAt: number,
    state: ConnectionState,
  ): TelemetryReading {
    return { key, label, value, unit, precision, updatedAt, state };
  }

  private minimumVisibleDelta(reading: TelemetryReading): number {
    return reading.precision === 0 ? 2 : 1 / Math.pow(10, reading.precision);
  }

  private numberValue(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }

    return undefined;
  }

  private stringValue(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
  }

  private relayFromPayload(value: unknown): RelayState | undefined {
    const relay = this.stringValue(value)?.toUpperCase();
    return relay === 'ON' || relay === 'OFF' ? relay : undefined;
  }
}


