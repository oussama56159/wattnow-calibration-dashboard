import {
  CalibrationMode,
  CosPhiMode,
  CtGroup,
  DeviceSnapshot,
  MeasurementStatus,
  PhaseTelemetry,
  SafetyStatus,
} from '../core/telemetry.model';
import { REQUIRED_STABLE_FRAMES } from './stability';

export type NumericRange = [number, number];

export const RSSI_RANGE: NumericRange = [13, 25];
export const FREQUENCY_RANGE: NumericRange = [49.5, 50.5];
export const VOLTAGE_RANGE: NumericRange = [229.8, 230.1];
export const PF_NORMAL_RANGE: NumericRange = [0.98, 1.0];
export const PF_PHASE_ONLY_RANGE: NumericRange = [0.48, 0.51];
export const CURRENT_RANGE_10A: NumericRange = [9.9, 10.1];
export const CURRENT_RANGE_1000A: NumericRange = [99.5, 100.5];
export const HARD_CURRENT_RANGE_10A: NumericRange = [9.5, 10.5];
export const REACTIVE_RANGE_10A: NumericRange = [-1, 1.5];
export const REACTIVE_RANGE_1000A: NumericRange = [-10, 15];
export const POWER_RANGE_10A: NumericRange = [2297, 2303];
export const POWER_RANGE_1000A: NumericRange = [22000, 24000];

export function inRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

export function currentRangeFor(ctGroup: CtGroup): NumericRange {
  return ctGroup === '10A CTs' ? CURRENT_RANGE_10A : CURRENT_RANGE_1000A;
}

export function reactiveRangeFor(ctGroup: CtGroup): NumericRange {
  return ctGroup === '10A CTs' ? REACTIVE_RANGE_10A : REACTIVE_RANGE_1000A;
}

export function powerRangeFor(ctGroup: CtGroup): NumericRange {
  return ctGroup === '10A CTs' ? POWER_RANGE_10A : POWER_RANGE_1000A;
}

export function pfRangeFor(cosPhiMode: CosPhiMode): NumericRange {
  return cosPhiMode === 'Phase only' ? PF_PHASE_ONLY_RANGE : PF_NORMAL_RANGE;
}

export function phaseAverage(device: DeviceSnapshot, readingKey: keyof Omit<PhaseTelemetry, 'phase'>): number {
  const total = device.phases.reduce((sum, phase) => sum + phase[readingKey].value, 0);
  return total / device.phases.length;
}

export function measurementStatusesFor(device: DeviceSnapshot): MeasurementStatus[] {
  const currentRange = currentRangeFor(device.ctGroup);
  const reactiveRange = reactiveRangeFor(device.ctGroup);
  const powerRange = powerRangeFor(device.ctGroup);
  const pfRange = pfRangeFor(device.cosPhiMode);

  return [
    rangeStatus('rssi', 'RSSI', [device.rssi.value], RSSI_RANGE, 'dB'),
    rangeStatus('frequency', 'Frequency', [device.frequency.value], FREQUENCY_RANGE, 'Hz'),
    rangeStatus('voltage', 'Voltage', device.phases.map((phase) => phase.voltage.value), VOLTAGE_RANGE, 'V'),
    rangeStatus('current', 'Current', device.phases.map((phase) => phase.current.value), currentRange, 'A'),
    rangeStatus('activePower', 'Active P', device.phases.map((phase) => phase.activePower.value), powerRange, 'W'),
    rangeStatus('apparentPower', 'Apparent P', device.phases.map((phase) => phase.apparentPower.value), powerRange, 'VA'),
    rangeStatus('reactivePower', 'Reactive P', device.phases.map((phase) => phase.reactivePower.value), reactiveRange, 'VAR'),
    rangeStatus('powerFactor', 'PF', device.phases.map((phase) => phase.powerFactor.value), pfRange, ''),
  ];
}

export function hardCurrentWarningFor(device: DeviceSnapshot): string {
  const average = phaseAverage(device, 'current');
  const [min, max] = device.ctGroup === '10A CTs' ? HARD_CURRENT_RANGE_10A : CURRENT_RANGE_1000A;

  if (average < min || average > max) {
    return `Current outside [${min}; ${max}] A`;
  }

  return '';
}

export function safetyReasonsFor(device: DeviceSnapshot): string[] {
  const reasons: string[] = [];
  const hardCurrent = hardCurrentWarningFor(device);

  if (device.connectionState === 'stale') {
    reasons.push('STALE DATA: telemetry is not current');
  }

  if (hardCurrent) {
    reasons.push(hardCurrent);
  }

  if (device.calibrationState === 'locked') {
    reasons.push('Safety lock is active');
  }

  if (!device.baselineCaptured) {
    reasons.push('DiagAde baseline required before calibration');
  }

  if (device.cosPhiMode === 'Detecting') {
    reasons.push('Waiting for two stable cos phi frames');
  }

  if (device.stableFrameCount < REQUIRED_STABLE_FRAMES) {
    reasons.push(`Measurements not stable yet (${device.stableFrameCount}/${REQUIRED_STABLE_FRAMES})`);
  }

  const blockedMeasurement = measurementStatusesFor(device).find((status) => status.status === 'blocked');
  if (blockedMeasurement && !(hardCurrent && blockedMeasurement.key === 'current')) {
    reasons.push(blockedMeasurement.message);
  }

  return reasons;
}

export function safetyStatusFor(device: DeviceSnapshot): SafetyStatus {
  if (device.connectionState === 'stale' || hardCurrentWarningFor(device) || device.calibrationState === 'locked') {
    return 'blocked';
  }

  if (safetyReasonsFor(device).length) {
    return 'warning';
  }

  return 'ready';
}

export function measurementsGreenFor(device: DeviceSnapshot, mode: CalibrationMode): boolean {
  const fresh = device.connectionState !== 'stale';
  if (!fresh || hardCurrentWarningFor(device)) {
    return false;
  }

  if (mode === 'Phase Calibration') {
    if (device.cosPhiMode !== 'Phase only' && device.cosPhiMode !== 'Normal') {
      return false;
    }

    const pfRange = pfRangeFor(device.cosPhiMode);
    return device.phases.every((phase) => inRange(phase.powerFactor.value, pfRange[0], pfRange[1]));
  }

  if (mode !== 'U/I Calibration' && mode !== 'Power Calibration') {
    return true;
  }

  if (device.cosPhiMode !== 'Normal') {
    return false;
  }

  const currentRange = currentRangeFor(device.ctGroup);
  const reactiveRange = reactiveRangeFor(device.ctGroup);
  const powerRange = powerRangeFor(device.ctGroup);

  return (
    inRange(device.rssi.value, RSSI_RANGE[0], RSSI_RANGE[1]) &&
    inRange(device.frequency.value, FREQUENCY_RANGE[0], FREQUENCY_RANGE[1]) &&
    device.phases.every((phase) => inRange(phase.voltage.value, VOLTAGE_RANGE[0], VOLTAGE_RANGE[1])) &&
    device.phases.every((phase) => inRange(phase.current.value, currentRange[0], currentRange[1])) &&
    device.phases.every((phase) => inRange(phase.reactivePower.value, reactiveRange[0], reactiveRange[1])) &&
    device.phases.every((phase) => inRange(phase.powerFactor.value, PF_NORMAL_RANGE[0], PF_NORMAL_RANGE[1])) &&
    device.phases.every(
      (phase) =>
        inRange(phase.activePower.value, powerRange[0], powerRange[1]) &&
        inRange(phase.apparentPower.value, powerRange[0], powerRange[1]),
    )
  );
}

function rangeStatus(
  key: MeasurementStatus['key'],
  label: string,
  values: number[],
  range: NumericRange,
  unit: string,
): MeasurementStatus {
  const outside = values.find((value) => !inRange(value, range[0], range[1]));
  if (outside === undefined) {
    return { key, label, status: 'ready', message: `${label} OK [${range[0]}; ${range[1]}] ${unit}`.trim() };
  }

  return { key, label, status: 'blocked', message: `${label} outside [${range[0]}; ${range[1]}] ${unit}`.trim() };
}
