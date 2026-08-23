import { WattnowCalibrationConfig } from '../app/wattnow-calibration';

/**
 * Production environment for the standalone dashboard. When the dashboard is
 * embedded in the main Wattnow app, these values come from that app's own
 * environment files instead (see README "Integration contract").
 *
 * Omitting `dashboard` here keeps the dashboard's built-in defaults.
 */
export const environment = {
  production: true,
  dashboard: {
    // mqttTopicRoot: 'wattnow-v2',
    // defaultBrokerId: 'local',
    // mqttBrokers: { ... },
  } as Partial<WattnowCalibrationConfig>,
};
