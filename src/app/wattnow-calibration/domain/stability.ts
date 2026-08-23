import { DeviceSnapshot } from '../core/telemetry.model';

/**
 * Frame-to-frame stability rules. A frame counts as stable when frequency,
 * per-phase voltage, current, and power factor all stay within the limits
 * below compared to the previous frame.
 */
export const REQUIRED_STABLE_FRAMES = 3;

export const STABILITY_LIMITS = {
  frequency: 0.05,
  voltage: 0.2,
  current10A: 0.05,
  current100A: 0.3,
  powerFactor: 0.01,
};

export function isFrameStable(previous: DeviceSnapshot, next: DeviceSnapshot): boolean {
  return (
    Math.abs(previous.frequency.value - next.frequency.value) <= STABILITY_LIMITS.frequency &&
    next.phases.every((phase, index) => {
      const previousPhase = previous.phases[index];
      const currentLimit = next.ctGroup === '1000A CTs' ? STABILITY_LIMITS.current100A : STABILITY_LIMITS.current10A;
      return (
        Math.abs(previousPhase.voltage.value - phase.voltage.value) <= STABILITY_LIMITS.voltage &&
        Math.abs(previousPhase.current.value - phase.current.value) <= currentLimit &&
        Math.abs(previousPhase.powerFactor.value - phase.powerFactor.value) <= STABILITY_LIMITS.powerFactor
      );
    })
  );
}

export function withStabilityState(previous: DeviceSnapshot, next: DeviceSnapshot): DeviceSnapshot {
  return {
    ...next,
    stableFrameCount: isFrameStable(previous, next) ? previous.stableFrameCount + 1 : 1,
  };
}
