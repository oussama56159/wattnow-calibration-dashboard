import { CalibrationMode, DeviceSnapshot } from '../core/telemetry.model';
import {
  PF_NORMAL_RANGE,
  VOLTAGE_RANGE,
  currentRangeFor,
  hardCurrentWarningFor,
  inRange,
  pfRangeFor,
  powerRangeFor,
} from './safety-ranges';
import { REQUIRED_STABLE_FRAMES } from './stability';

export function anyCalibrationActive(devices: DeviceSnapshot[]): boolean {
  return devices.some((device) => !!device.activeCalibration);
}

/** Shared preconditions for every command that touches the devices. */
export function commonBlockReason(devices: DeviceSnapshot[], brokerConnected: boolean, requireFreshTelemetry: boolean): string {
  if (!brokerConnected) {
    return 'broker is not connected';
  }

  if (!devices.length) {
    return 'no active SNs';
  }

  if (devices.some((device) => device.calibrationState === 'running' || device.calibrationState === 'waiting_for_baseline')) {
    return 'a command is already in progress';
  }

  const hardLocked = devices.find((device) => hardCurrentWarningFor(device));
  if (hardLocked) {
    return `${hardLocked.sn}: ${hardCurrentWarningFor(hardLocked)}`;
  }

  if (devices.some((device) => device.calibrationState === 'locked')) {
    return 'one or more SNs are safety locked';
  }

  if (requireFreshTelemetry && devices.some((device) => device.connectionState === 'stale')) {
    return 'fresh telemetry is required for all active SNs';
  }

  return '';
}

export function validateBlockReason(devices: DeviceSnapshot[], brokerConnected: boolean): string {
  return commonBlockReason(devices, brokerConnected, true);
}

export function resetBlockReason(devices: DeviceSnapshot[], brokerConnected: boolean): string {
  return commonBlockReason(devices, brokerConnected, false);
}

export function calibrationBlockReason(mode: CalibrationMode, devices: DeviceSnapshot[], brokerConnected: boolean): string {
  const common = commonBlockReason(devices, brokerConnected, true);
  if (common) {
    return common;
  }

  if (!devices.every((device) => device.baselineCaptured && device.diagReceived)) {
    return 'all active SNs must receive DiagAde and capture baseline first';
  }

  if (mode === 'Power Calibration') {
    const missing = devices.filter((device) => !device.uiCalibrationDone).map((device) => device.sn);
    if (missing.length) {
      return `Power calibration requires U/I calibration completed first (missing for: ${missing.join(', ')})`;
    }
  }

  if (devices.some((device) => device.stableFrameCount < REQUIRED_STABLE_FRAMES)) {
    return `measurements must stay stable for ${REQUIRED_STABLE_FRAMES} consecutive readings`;
  }

  if (mode === 'U/I Calibration' || mode === 'Power Calibration') {
    if (!devices.every((device) => device.cosPhiMode === 'Normal')) {
      return 'U/I and Power calibration require Normal mode from phiA/B/C';
    }
  }

  if (mode === 'Phase Calibration') {
    if (!devices.every((device) => device.cosPhiMode === 'Normal' || device.cosPhiMode === 'Phase only')) {
      return 'Phase calibration requires stable Normal or Phase-only mode detection';
    }
  }

  return '';
}

/** Whether live telemetry confirms the given calibration has reached its target values. */
export function calibrationCompleteFor(device: DeviceSnapshot, mode: CalibrationMode): boolean {
  if (mode === 'U/I Calibration') {
    const currentRange = currentRangeFor(device.ctGroup);
    return (
      device.phases.every((phase) => inRange(phase.voltage.value, VOLTAGE_RANGE[0], VOLTAGE_RANGE[1])) &&
      device.phases.every((phase) => inRange(phase.current.value, currentRange[0], currentRange[1]))
    );
  }

  if (mode === 'Phase Calibration') {
    const pfRange = pfRangeFor(device.cosPhiMode);
    return device.phases.every((phase) => inRange(phase.powerFactor.value, pfRange[0], pfRange[1]));
  }

  if (mode === 'Power Calibration') {
    const powerRange = powerRangeFor(device.ctGroup);
    return device.phases.every(
      (phase) =>
        inRange(phase.activePower.value, powerRange[0], powerRange[1]) &&
        inRange(phase.apparentPower.value, powerRange[0], powerRange[1]),
    );
  }

  return true;
}
