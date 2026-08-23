import { CosPhiMode, DeviceSnapshot, PhaseTelemetry } from '../core/telemetry.model';

export const COS_PHI_NORMAL_THRESHOLD = 0.8;
export const COS_PHI_PHASE_ONLY_THRESHOLD = 0.6;
export const REQUIRED_COS_PHI_STABLE_READS = 2;

export function averageCosPhi(phases: Pick<PhaseTelemetry, 'powerFactor'>[]): number {
  const total = phases.reduce((sum, phase) => sum + phase.powerFactor.value, 0);
  return Number((total / phases.length).toFixed(2));
}

/**
 * Detects the operating mode from the average cos phi. A candidate mode is
 * only accepted after REQUIRED_COS_PHI_STABLE_READS consecutive frames.
 */
export function detectCosPhiMode(
  device: DeviceSnapshot,
  cosPhiValue: number,
): Pick<DeviceSnapshot, 'cosPhiMode' | 'cosPhiValue' | 'cosPhiStableCandidate' | 'cosPhiStableReads'> {
  const candidate: CosPhiMode | undefined =
    cosPhiValue > COS_PHI_NORMAL_THRESHOLD
      ? 'Normal'
      : cosPhiValue < COS_PHI_PHASE_ONLY_THRESHOLD
        ? 'Phase only'
        : undefined;

  if (!candidate) {
    return {
      cosPhiMode: device.cosPhiMode,
      cosPhiValue,
      cosPhiStableCandidate: undefined,
      cosPhiStableReads: 0,
    };
  }

  const stableReads = device.cosPhiStableCandidate === candidate ? device.cosPhiStableReads + 1 : 1;

  return {
    cosPhiMode: stableReads >= REQUIRED_COS_PHI_STABLE_READS ? candidate : device.cosPhiMode,
    cosPhiValue,
    cosPhiStableCandidate: candidate,
    cosPhiStableReads: stableReads,
  };
}
