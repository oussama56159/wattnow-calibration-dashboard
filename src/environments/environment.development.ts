import { WattnowCalibrationConfig } from '../app/wattnow-calibration';

/**
 * Development environment (used by `ng serve`). Same contract as
 * environment.ts — override only what differs for local lab testing.
 */
export const environment = {
  production: false,
  dashboard: {
    // mqttTopicRoot: 'wattnow-v2',
    // defaultBrokerId: 'local',
    // mqttBrokers: { ... },
  } as Partial<WattnowCalibrationConfig>,
};
