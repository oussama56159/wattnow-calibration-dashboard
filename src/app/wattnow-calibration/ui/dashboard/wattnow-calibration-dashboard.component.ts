import { DatePipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CalibrationMode, CtGroup, DeviceSnapshot, MeasurementKey, PhaseTelemetry, RelayState, TelemetryReading } from '../../core/telemetry.model';
import { TelemetryService } from '../../state/telemetry.service';
import { CalibrationService } from '../../workflow/calibration.service';

@Component({
  selector: 'app-wattnow-calibration-dashboard',
  imports: [DatePipe, FormsModule],
  templateUrl: './wattnow-calibration-dashboard.component.html',
  styleUrl: './wattnow-calibration-dashboard.component.css',
})
export class WattnowCalibrationDashboardComponent {
  protected readonly telemetry = inject(TelemetryService);
  protected readonly calibration = inject(CalibrationService);
  protected readonly devices = this.telemetry.devices;
  protected readonly selectedDevice = this.telemetry.selectedDevice;
  protected readonly commandLog = this.telemetry.commandLog;
  protected readonly selectedSn = this.telemetry.selectedSn;
  protected readonly brokerProfiles = this.telemetry.brokerProfiles;
  protected readonly selectedBroker = this.telemetry.selectedBroker;
  protected readonly selectedBrokerId = this.telemetry.selectedBrokerId;
  protected readonly brokerConnectionState = this.telemetry.brokerConnection;
  protected readonly sendingInterval = this.calibration.sendingInterval;
  protected readonly ctGroups = this.calibration.ctGroups;
  protected readonly allBaselinesCaptured = this.calibration.allBaselinesCaptured;
  protected readonly snInput = signal('sn-13-');
  protected readonly snError = signal('');
  protected readonly intervalInput = signal(String(this.calibration.sendingInterval()));
  protected readonly intervalError = signal('');
  protected readonly cognitoUsername = signal('oussama_touati');
  protected readonly cognitoPassword = signal('');
  protected readonly cognitoError = signal('');
  protected readonly relayCommandSent = signal<RelayState | undefined>(undefined);
  protected readonly calibrationModes: CalibrationMode[] = [
    'Validate Calibration',
    'U/I Calibration',
    'Phase Calibration',
    'Power Calibration',
  ];

  protected readonly summaryReadings = computed(() => {
    const device = this.selectedDevice();
    return [device.rssi, device.frequency];
  });

  protected readonly deviceOverview = computed(() =>
    this.devices()
      .slice(0, 5)
      .map((device) => ({
        sn: device.sn,
        name: device.name,
        isSelected: this.selectedSn() === device.sn,
        isHealthy: this.deviceIsHealthy(device),
        conditionLabel: this.deviceConditionLabel(device),
        averageCurrent: this.phaseAverage(device, 'current'),
        averageVoltage: this.phaseAverage(device, 'voltage'),
        cosPhiValue: device.cosPhiValue,
        frequency: device.frequency.value,
        rssi: device.rssi.value,
        lastSeenAt: device.lastSeenAt,
      })),
  );

  protected readonly ctRatios = computed(() => this.calibration.ctRatiosForGroup(this.selectedDevice().ctGroup));

  protected readonly averageCurrent = computed(() => {
    const phases = this.selectedDevice().phases;
    const total = phases.reduce((sum, phase) => sum + phase.current.value, 0);
    return total / phases.length;
  });

  protected readonly anyLocked = computed(() => this.devices().some((device) => device.calibrationState === 'locked'));

  protected readonly anyCalibrationActive = computed(() => this.devices().some((device) => !!device.activeCalibration));

  protected readonly currentRangeWarning = computed(() => {
    return this.currentRangeWarningFor(this.selectedDevice());
  });

  protected readonly availableCalibrationModes = computed<CalibrationMode[]>(() => {
    const mode = this.selectedDevice().cosPhiMode;

    if (mode === 'Phase only') {
      return ['Validate Calibration', 'Phase Calibration'];
    }

    if (mode === 'Normal') {
      return this.calibrationModes;
    }

    return ['Validate Calibration'];
  });

  protected readonly powerBlockReason = computed(() => {
    if (!this.availableCalibrationModes().includes('Power Calibration')) {
      return '';
    }

    return this.calibration.calibrationDisabledReason('Power Calibration');
  });

  protected readonly blockBannerText = computed(() => {
    const reason = this.powerBlockReason();
    if (!reason) {
      return '';
    }

    const subject = reason.includes('U/I calibration') ? 'Power Calibration' : 'Calibration';
    return `${subject} is blocked: ${reason}`;
  });

  protected readonly selectedBrokerNeedsCognitoLogin = computed(() => {
    const cognito = this.selectedBroker().awsIot?.cognito;
    return !!cognito?.userPoolId && !!cognito.userPoolClientId;
  });

  protected readonly calibrationParameters = computed(() => {
    const device = this.selectedDevice();

    if (device.cosPhiMode === 'Phase only') {
      return [
        'Detected from average phiA/B/C < 0.6 for 2 stable frames',
        'CALIBRATION_ENABLE: 1',
        'CALIBRATION_PHASE_ENABLE: 1',
        'Only Phase Calibration is available',
      ];
    }

    if (device.cosPhiMode === 'Normal') {
      return [
        'Detected from average phiA/B/C > 0.8 for 2 stable frames',
        'Nominal voltage A/B/C: 230 V',
        `Nominal current A/B/C: ${device.ctGroup === '1000A CTs' ? 100 : 10} A`,
        'U/I, Phase, and Power Calibration are available',
      ];
    }

    return [
      'Waiting for 2 stable cos phi telemetry frames',
      'Only Validate Calibration is available while detecting',
    ];
  });

  protected selectDevice(sn: string): void {
    this.telemetry.selectDevice(sn);
  }

  protected addSerialNumber(): void {
    const error = this.telemetry.addSerialNumber(this.snInput());
    this.snError.set(error ?? '');

    if (!error) {
      this.snInput.set('sn-13-');
    }
  }

  protected removeSerialNumber(sn: string): void {
    this.telemetry.removeSerialNumber(sn);
  }

  protected removeSelectedSerialNumber(): void {
    const sn = this.selectedSn();
    if (sn) {
      this.telemetry.removeSerialNumber(sn);
    }
  }

  protected clearAllSerialNumbers(): void {
    this.telemetry.clearAllSerialNumbers();
  }

  protected selectBroker(brokerId: string): void {
    const broker = this.brokerProfiles.find((profile) => profile.id === brokerId);
    if (broker?.awsIot?.cognito?.username) {
      this.cognitoUsername.set(broker.awsIot.cognito.username);
    }
    this.cognitoError.set('');
    this.telemetry.selectBroker(brokerId);
  }

  protected connectBroker(): void {
    if (this.selectedBrokerNeedsCognitoLogin()) {
      const username = this.cognitoUsername().trim();
      const password = this.cognitoPassword();
      if (!username || !password) {
        this.cognitoError.set('Enter the Cognito username and password before connecting to AWS IoT.');
        return;
      }
      this.cognitoError.set('');
      this.telemetry.setBrokerCognitoLogin(username, password);
    }
    this.telemetry.connectBroker();
  }

  protected disconnectBroker(): void {
    this.telemetry.disconnectBroker();
  }

  protected selectCtGroup(group: CtGroup): void {
    this.calibration.setCtGroup(group);
  }

  protected selectCtRatio(ctRatio: string): void {
    this.calibration.setCtRatio(ctRatio);
  }

  protected runCalibration(mode: CalibrationMode): void {
    if (mode !== 'Validate Calibration') {
      const count = this.devices().length;
      const confirmed = window.confirm(`You are about to calibrate ${count} active device${count === 1 ? '' : 's'}. Continue?`);
      if (!confirmed) {
        return;
      }
    }

    this.calibration.runCalibration(mode);
  }

  protected resetNvm(): void {
    const confirmed = window.confirm('Reset NVM will invalidate the captured baseline and lock calibration until the device is validated again. Continue?');
    if (!confirmed) {
      return;
    }

    this.calibration.resetNvm();
  }

  protected releaseSafetyLock(sn: string): void {
    this.calibration.releaseSafetyLock(sn);
  }

  protected releaseAllLocks(): void {
    for (const device of this.devices()) {
      this.calibration.releaseSafetyLock(device.sn);
    }
    this.telemetry.recordCommand('Safety locks released', this.telemetry.activeSnsLabel());
  }

  protected setRelay(state: RelayState): void {
    this.relayCommandSent.set(state);
    this.calibration.setRelay(state);
  }

  protected isRelayButtonActive(state: RelayState): boolean {
    return this.relayCommandSent() === state && this.selectedDevice().relayState === state;
  }

  protected saveData(): void {
    this.calibration.saveData();
  }

  protected saveLog(): void {
    this.calibration.saveLog();
  }

  protected setSendingInterval(raw: string | number | null): void {
    const parsed = Number(raw);
    const normalized = Math.round(parsed);

    if (raw === '' || raw === null || !Number.isFinite(parsed) || normalized < 1 || normalized > 300) {
      this.intervalError.set('Interval must be between 1 and 300 seconds.');
      this.intervalInput.set(String(this.sendingInterval()));
      return;
    }

    this.intervalError.set('');
    this.intervalInput.set(String(normalized));
    this.calibration.setSendingInterval(normalized);
  }

  protected resetNvmDisabledReason(): string {
    return this.calibration.resetNvmDisabledReason();
  }

  protected generateReport(): void {
    this.calibration.generateReport();
  }

  protected emergencyStop(): void {
    this.calibration.emergencyStop();
  }

  protected deviceSafetyStatus(device: DeviceSnapshot): 'ready' | 'warning' | 'blocked' {
    return this.telemetry.safetyStatusFor(device);
  }

  protected safetyLabel(device: DeviceSnapshot): string {
    const status = this.deviceSafetyStatus(device);
    return status.toUpperCase();
  }

  protected calibrationBadge(device: DeviceSnapshot): string {
    if (device.calibrationState === 'complete') {
      return device.lastCompletedCalibration ? `Done: ${device.lastCompletedCalibration}` : 'Done';
    }

    if (device.calibrationState === 'timeout') {
      return 'Timed out';
    }

    if (device.calibrationState === 'error') {
      return 'Error';
    }

    if (device.calibrationState === 'running') {
      return device.activeCalibration ? `Running: ${device.activeCalibration}` : 'Running';
    }

    if (device.calibrationState === 'waiting_for_baseline') {
      return 'Waiting baseline';
    }

    if (device.calibrationState === 'baseline_ready') {
      return 'Baseline ready';
    }

    if (device.calibrationState === 'locked') {
      return 'Locked';
    }

    if (!device.baselineCaptured) {
      return 'No baseline';
    }

    return 'Ready';
  }

  protected safetyReason(device: DeviceSnapshot): string {
    const reasons = this.telemetry.safetyReasonsFor(device);
    return reasons.length ? reasons.join(' \u2022 ') : 'System stable';
  }

  protected measurementStatus(device: DeviceSnapshot, key: MeasurementKey): 'ready' | 'warning' | 'blocked' {
    return this.telemetry.measurementStatusesFor(device).find((status) => status.key === key)?.status ?? 'ready';
  }

  protected measurementMessage(device: DeviceSnapshot, key: MeasurementKey): string {
    return this.telemetry.measurementStatusesFor(device).find((status) => status.key === key)?.message ?? 'No status';
  }

  protected isLocked(device: DeviceSnapshot): boolean {
    return (
      this.brokerConnectionState() !== 'Connected' ||
      !!this.currentRangeWarning() ||
      device.connectionState === 'stale' ||
      device.calibrationState === 'locked' ||
      device.calibrationState === 'running' ||
      (!this.allBaselinesCaptured() && device.activeCalibration !== 'Validate Calibration')
    );
  }

  protected isCalibrationDisabled(mode: CalibrationMode): boolean {
    return this.calibration.isCalibrationDisabled(mode, this.selectedDevice());
  }

  protected calibrationDisabledReason(mode: CalibrationMode): string {
    return this.calibration.calibrationDisabledReason(mode);
  }

  protected readingValue(reading: TelemetryReading): string {
    if (!reading.everReceived) {
      return '—';
    }

    return reading.value.toFixed(reading.precision);
  }

  protected stabilityLabel(device: DeviceSnapshot): string {
    const required = this.telemetry.requiredStableFrames();
    if (device.stableFrameCount >= required) {
      return `${required}/${required}`;
    }

    return `${device.stableFrameCount}/${required}`;
  }

  protected stabilityTitle(device: DeviceSnapshot): string {
    return `${device.stableFrameCount} consecutive stable readings received`;
  }

  protected commandTime(createdAt: number): Date {
    return new Date(createdAt);
  }

  protected readingTrack(_index: number, reading: TelemetryReading): string {
    return reading.key;
  }

  protected phaseAverage(device: DeviceSnapshot, readingKey: keyof Omit<PhaseTelemetry, 'phase'>): number {
    const total = device.phases.reduce((sum, phase) => sum + phase[readingKey].value, 0);
    return total / device.phases.length;
  }

  protected deviceIsHealthy(device: DeviceSnapshot): boolean {
    return (
      this.brokerConnectionState() === 'Connected' &&
      device.connectionState !== 'stale' &&
      device.calibrationState !== 'locked' &&
      device.baselineCaptured &&
      !this.currentRangeWarningFor(device)
    );
  }

  protected deviceConditionLabel(device: DeviceSnapshot): string {
    if (this.brokerConnectionState() !== 'Connected') {
      return 'Broker off';
    }

    if (device.connectionState === 'stale') {
      return 'STALE DATA';
    }

    if (device.calibrationState === 'locked') {
      return 'LOCKED';
    }

    if (!device.baselineCaptured) {
      return 'NO BASELINE';
    }

    if (this.currentRangeWarningFor(device)) {
      return 'RANGE BLOCK';
    }

    if (device.calibrationState === 'running') {
      return 'CALIBRATING';
    }

    if (device.connectionState === 'sticky') {
      return 'WARNING';
    }

    return 'BLOCKED';
  }

  protected currentRangeWarningFor(device: DeviceSnapshot): string {
    const average = this.phaseAverage(device, 'current');

    return this.telemetry.hardCurrentWarningFor(device);
  } 

  protected phaseTrack(_index: number, phase: PhaseTelemetry): string {
    return phase.phase;
  }

  protected deviceTrack(_index: number, device: DeviceSnapshot): string {
    return device.sn;
  }
}

