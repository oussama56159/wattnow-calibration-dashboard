import { Injectable, computed, signal } from '@angular/core';
import { CalibrationDeviceResult, CalibrationMode, CalibrationSessionLog, CtGroup, DeviceSnapshot, RelayState } from '../core/telemetry.model';
import {
  anyCalibrationActive as anyCalibrationActiveFor,
  calibrationBlockReason as calibrationBlocked,
  resetBlockReason as resetBlocked,
  validateBlockReason as validateBlocked,
} from '../domain/calibration-gates';
import { formatDataFrame } from '../domain/data-export';
import { TelemetryService } from '../state/telemetry.service';
import { MqttService } from '../transport/mqtt.service';

const COMMAND_TIMEOUT_MS = 30000;

const CT_RATIOS_BY_GROUP: Record<CtGroup, string[]> = {
  '10A CTs': ['CT_600A', 'CT_200A', 'CT_5A'],
  '1000A CTs': ['CT_1000A', 'CT_2000A', 'CT_4000A', 'CT_RCG'],
};

@Injectable({ providedIn: 'root' })
export class CalibrationService {
  private readonly sendingIntervalState = signal(10);
  private readonly sessionIdState = signal(0);
  private readonly sessionLogsState = signal<CalibrationSessionLog[]>([]);
  private readonly timeoutHandles = new Map<string, number>();

  readonly sendingInterval = this.sendingIntervalState.asReadonly();
  readonly ctGroups: CtGroup[] = ['10A CTs', '1000A CTs'];
  readonly allBaselinesCaptured = computed(() => this.telemetry.allBaselinesCaptured());
  readonly sessionLogs = this.sessionLogsState.asReadonly();
  readonly commandTimeoutMs = COMMAND_TIMEOUT_MS;

  constructor(
    private readonly mqtt: MqttService,
    private readonly telemetry: TelemetryService,
  ) {}

  ctRatiosForGroup(group: CtGroup): string[] {
    return CT_RATIOS_BY_GROUP[group];
  }

  setCtGroup(group: CtGroup): void {
    if (this.anyCalibrationActive(this.telemetry.devices())) {
      this.telemetry.recordCommand('CT group change blocked: a command is already in progress', this.telemetry.activeSnsLabel());
      return;
    }

    const defaultCt = CT_RATIOS_BY_GROUP[group][0];
    this.telemetry.updateAllDevices((device) => ({
      ...device,
      ctGroup: group,
      ctRatio: defaultCt,
      uiCalibrationDone: false,
      relayState: group === '1000A CTs' ? 'OFF' : device.relayState,
    }));
    void this.broadcast(`CT group changed to ${group}`, { cmd: defaultCt });
  }

  setCtRatio(ctRatio: string): void {
    if (this.anyCalibrationActive(this.telemetry.devices())) {
      this.telemetry.recordCommand('CT change blocked: a command is already in progress', this.telemetry.activeSnsLabel());
      return;
    }

    this.telemetry.updateAllDevices((device) => ({ ...device, ctRatio, uiCalibrationDone: false }));
    void this.broadcast(`CT changed to ${ctRatio}`, { cmd: ctRatio });
  }

  validateCalibration(): void {
    const devices = this.telemetry.devices();
    const blockedReason = validateBlocked(devices, this.brokerConnected());
    if (blockedReason) {
      this.telemetry.recordCommand(`Validate Calibration blocked: ${blockedReason}`, this.telemetry.activeSnsLabel());
      return;
    }

    this.telemetry.updateAllDevices((device) => ({
      ...device,
      calibrationState: 'waiting_for_baseline',
      commandStage: 'command_sent',
      activeCalibration: 'Validate Calibration',
      diagReceived: false,
      baselineCaptured: false,
    }));
    this.startSession('Validate Calibration');
    void this.broadcast('Diagnostic ADE command sent; waiting for DiagAde', { diag_mode_ade: 1 }).then((published) => {
      if (published) {
        this.armTimeouts('Validate Calibration');
        return;
      }

      this.telemetry.updateAllDevices((device) => ({ ...device, calibrationState: 'error', commandStage: 'failed', activeCalibration: undefined }));
      this.finishLatestSession('failed', 'Diagnostic ADE command publish failed');
    });
  }

  runCalibration(mode: CalibrationMode): void {
    if (mode === 'Validate Calibration') {
      this.validateCalibration();
      return;
    }

    const devices = this.telemetry.devices();
    const blockedReason = calibrationBlocked(mode, devices, this.brokerConnected());
    if (blockedReason) {
      this.telemetry.recordCommand(`${mode} blocked: ${blockedReason}`, this.telemetry.activeSnsLabel());
      return;
    }

    this.telemetry.updateAllDevices((device) => ({ ...device, calibrationState: 'running', commandStage: 'command_sent', activeCalibration: mode }));
    this.startSession(mode);
    void this.broadcast(`${mode} command sent; waiting for confirming telemetry`, this.payloadForCalibration(mode, devices[0])).then((published) => {
      if (published) {
        this.armTimeouts(mode);
        return;
      }

      this.telemetry.updateAllDevices((device) => ({ ...device, calibrationState: 'error', commandStage: 'failed', activeCalibration: undefined }));
      this.finishLatestSession('failed', `${mode} command publish failed`);
    });
  }

  resetNvm(): void {
    const devices = this.telemetry.devices();
    const blockedReason = resetBlocked(devices, this.brokerConnected());
    if (blockedReason) {
      this.telemetry.recordCommand(`Reset NVM blocked: ${blockedReason}`, this.telemetry.activeSnsLabel());
      return;
    }

    this.startSession('Reset NVM');
    void this.broadcast('Reset NVM command sent; previous baselines invalidated', { RESET_NVM_CALIBRATION_VALUES: 1 }).then((published) => {
      if (!published) {
        this.finishLatestSession('failed', 'Reset NVM command publish failed');
        return;
      }

      this.telemetry.updateAllDevices((device) => ({
        ...device,
        calibrationState: 'idle',
        commandStage: 'command_sent',
        activeCalibration: undefined,
        diagReceived: false,
        baselineCaptured: false,
        uiCalibrationDone: false,
      }));
      this.finishLatestSession('command_sent');
    });
  }

  releaseSafetyLock(sn: string): void {
    this.telemetry.updateDevice(sn, (device) => ({ ...device, calibrationState: 'idle' }));
  }

  setRelay(state: RelayState): void {
    const devices = this.telemetry.devices();
    if (devices.some((device) => device.ctGroup === '1000A CTs')) {
      this.telemetry.recordCommand('Relay command blocked: relay is not available for 1000A CTs', this.telemetry.activeSnsLabel());
      return;
    }

    const blockedReason = resetBlocked(devices, this.brokerConnected());
    if (blockedReason) {
      this.telemetry.recordCommand(`Relay ${state} blocked: ${blockedReason}`, this.telemetry.activeSnsLabel());
      return;
    }

    void this.broadcast(`Relay ${state} command sent`, { SET_RELAY: state === 'ON' ? 1 : 0 }).then((published) => {
      if (published) {
        this.telemetry.updateAllDevices((device) => ({ ...device, relayState: state }));
      }
    });
  }

  setSendingInterval(seconds: number): void {
    const normalized = Math.round(Number(seconds));
    if (!Number.isFinite(normalized) || normalized < 1 || normalized > 300) {
      this.telemetry.recordCommand('Sending interval blocked: value must be between 1 and 300 seconds', this.telemetry.activeSnsLabel());
      return;
    }

    this.sendingIntervalState.set(normalized);
    this.telemetry.setSendingIntervalSeconds(normalized);
    void this.broadcast(`Sending interval command sent: ${normalized}s`, { sending_interval: normalized });
  }

  emergencyStop(): void {
    const hadActiveCalibration = this.anyCalibrationActive(this.telemetry.devices());
    this.clearTimeouts();
    this.telemetry.updateAllDevices((device) => ({
      ...device,
      calibrationState: 'locked',
      commandStage: device.activeCalibration ? 'failed' : device.commandStage,
      activeCalibration: undefined,
    }));
    this.finishLatestSession('failed', 'Emergency stop');
    this.telemetry.recordCommand('Emergency stop triggered; all calibrations halted', this.telemetry.activeSnsLabel());

    if (hadActiveCalibration) {
      void this.broadcast('Emergency stop: calibration abort sent (CALIBRATION_ENABLE 0)', { CALIBRATION_ENABLE: 0 });
    }
  }

  resetNvmDisabledReason(): string {
    const devices = this.telemetry.devices();
    if (this.telemetry.brokerState() !== 'Connected') {
      return 'broker is not connected';
    }

    if (this.anyCalibrationActive(devices)) {
      return 'a command is already in progress';
    }

    return '';
  }

  anyCalibrationActive(devices: DeviceSnapshot[]): boolean {
    return anyCalibrationActiveFor(devices);
  }

  private brokerConnected(): boolean {
    return this.telemetry.brokerState() === 'Connected';
  }

  saveData(): void {
    const sns = this.telemetry.activeSns();
    if (!sns.length) {
      this.telemetry.recordCommand('Save Data: no active SNs to export', 'all');
      return;
    }

    for (const sn of sns) {
      const frames = this.telemetry.dataFramesFor(sn);
      if (!frames.length) {
        this.telemetry.recordCommand('Save Data: no telemetry frames captured yet', sn);
        continue;
      }

      // Wattnow export format: one raw data frame (JSON) per line, file named after the SN.
      const lines = frames.map((frame) => formatDataFrame(frame));
      this.downloadTextFile(sn, `${lines.join('\n')}\n`);
      this.telemetry.recordCommand(`Save Data: exported ${frames.length} frame${frames.length === 1 ? '' : 's'}`, sn);
    }
  }

  private downloadTextFile(fileName: string, content: string): void {
    const blob = new Blob([content], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  saveLog(): void {
    this.telemetry.recordCommand('Save Log requires Wattnow storage/export decision; no backend API is configured yet', this.telemetry.activeSnsLabel());
  }

  generateReport(): void {
    this.telemetry.recordCommand('Report requires Wattnow PDF/report API decision; no backend API is configured yet', this.telemetry.activeSnsLabel());
  }

  isCalibrationDisabled(mode: CalibrationMode, selectedDevice: DeviceSnapshot): boolean {
    if (mode === 'Validate Calibration') {
      return !!validateBlocked(this.telemetry.devices(), this.brokerConnected());
    }

    return !!calibrationBlocked(mode, this.telemetry.devices(), this.brokerConnected());
  }

  calibrationDisabledReason(mode: CalibrationMode): string {
    if (mode === 'Validate Calibration') {
      return validateBlocked(this.telemetry.devices(), this.brokerConnected());
    }

    return calibrationBlocked(mode, this.telemetry.devices(), this.brokerConnected());
  }

  private async broadcast(label: string, payload: unknown): Promise<boolean> {
    const sns = this.telemetry.activeSns();
    if (!sns.length) {
      this.telemetry.recordCommand(`${label} blocked: no active SNs`, 'none');
      return false;
    }

    if (this.telemetry.brokerState() !== 'Connected') {
      this.telemetry.recordCommand(`${label} blocked: broker is not connected`, this.telemetry.activeSnsLabel());
      return false;
    }

    const results = await Promise.all(sns.map((sn) => this.mqtt.publish(this.mqtt.commandTopic(sn), payload).then((sent) => ({ sn, sent }))));
    const failed = results.filter((result) => !result.sent).map((result) => result.sn);

    if (failed.length) {
      this.telemetry.recordCommand(`${label}; publish failed for ${failed.join(', ')}`, this.telemetry.activeSnsLabel());
      return false;
    }

    this.telemetry.recordCommand(label, this.telemetry.activeSnsLabel());
    return true;
  }

  private startSession(mode: CalibrationSessionLog['mode']): void {
    const devices = this.telemetry.devices();
    const id = this.sessionIdState() + 1;
    const initialMeasurements = Object.fromEntries(devices.map((device) => [device.sn, structuredClone(device)]));
    this.sessionIdState.set(id);
    this.sessionLogsState.update((sessions) => [
      {
        id,
        mode,
        sns: devices.map((device) => device.sn),
        ctGroup: devices[0]?.ctGroup ?? '10A CTs',
        ctRatio: devices[0]?.ctRatio ?? 'CT_600A',
        startedAt: Date.now(),
        initialMeasurements,
        results: devices.map((device): CalibrationDeviceResult => ({ sn: device.sn, status: 'command_sent' })),
      },
      ...sessions,
    ].slice(0, 20));
  }

  private finishLatestSession(status: CalibrationDeviceResult['status'], reason?: string): void {
    const devices = this.telemetry.devices();
    const finalMeasurements = Object.fromEntries(devices.map((device) => [device.sn, structuredClone(device)]));
    this.sessionLogsState.update((sessions) => {
      const [latest, ...rest] = sessions;
      if (!latest || latest.completedAt) {
        return sessions;
      }

      return [
        {
          ...latest,
          completedAt: Date.now(),
          finalMeasurements,
          results: devices.map((device) => ({ sn: device.sn, status: device.commandStage === 'idle' ? status : device.commandStage, reason })),
        },
        ...rest,
      ];
    });
  }

  private armTimeouts(mode: CalibrationMode): void {
    this.clearTimeouts();
    for (const sn of this.telemetry.activeSns()) {
      const handle = window.setTimeout(() => {
        let timedOut = false;
        this.telemetry.updateDevice(sn, (device) => {
          if (device.activeCalibration !== mode) {
            return device;
          }

          timedOut = true;
          return {
            ...device,
            calibrationState: 'timeout',
            commandStage: 'timeout',
            activeCalibration: undefined,
            safetyStatus: 'blocked',
            safetyReasons: [...device.safetyReasons, `${mode} timed out after ${COMMAND_TIMEOUT_MS / 1000}s`],
          };
        });

        if (!timedOut) {
          return;
        }

        this.finishLatestSession('timeout', `${mode} timeout`);
        this.telemetry.recordCommand(`${mode} timeout`, sn);
      }, COMMAND_TIMEOUT_MS);
      this.timeoutHandles.set(sn, handle);
    }
  }

  private clearTimeouts(): void {
    for (const handle of this.timeoutHandles.values()) {
      window.clearTimeout(handle);
    }
    this.timeoutHandles.clear();
  }
  private payloadForCalibration(mode: CalibrationMode, device: DeviceSnapshot): Record<string, number> {
    if (mode === 'Phase Calibration') {
      return {
        CALIBRATION_ENABLE: 1,
        CALIBRATION_PHASE_ENABLE: 1,
      };
    }

    if (mode === 'Power Calibration') {
      return {
        CALIBRATION_ENABLE: 1,
        CALIBRATION_POWER_ENABLE: 1,
        A_Current_Nominal: this.nominalCurrent(device),
        B_Current_Nominal: this.nominalCurrent(device),
        C_Current_Nominal: this.nominalCurrent(device),
        A_Voltage_Nominal: 230,
        B_Voltage_Nominal: 230,
        C_Voltage_Nominal: 230,
      };
    }

    return {
      CALIBRATION_ENABLE: 1,
      CALIBRATION_VOLTAGE_ENABLE: 1,
      CALIBRATION_CURRENT_ENABLE: 1,
      A_Voltage_Nominal: 230,
      B_Voltage_Nominal: 230,
      C_Voltage_Nominal: 230,
      A_Current_Nominal: this.nominalCurrent(device),
      B_Current_Nominal: this.nominalCurrent(device),
      C_Current_Nominal: this.nominalCurrent(device),
    };
  }

  private nominalCurrent(device: DeviceSnapshot): number {
    return device.ctGroup === '1000A CTs' ? 100 : 10;
  }
}


