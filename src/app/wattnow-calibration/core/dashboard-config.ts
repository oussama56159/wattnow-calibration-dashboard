import { InjectionToken, inject } from '@angular/core';
import { MqttBrokerConfig } from './mqtt.config';

/**
 * Everything environment-specific the dashboard needs. Host applications that
 * embed the dashboard provide WATTNOW_CALIBRATION_CONFIG (typically from their
 * own environment files); standalone runs fall back to DEFAULT_WATTNOW_CALIBRATION_CONFIG.
 */
export interface WattnowCalibrationConfig {
  /** Root of all MQTT topics, e.g. 'wattnow-v2' -> wattnow-v2/data/{sn}. */
  mqttTopicRoot: string;
  /** Broker profiles shown in the dropdown, keyed by profile id. */
  mqttBrokers: Record<string, MqttBrokerConfig>;
  /** Profile selected on first load; must be a key of mqttBrokers. */
  defaultBrokerId: string;
}

export const DEFAULT_WATTNOW_CALIBRATION_CONFIG: WattnowCalibrationConfig = {
  mqttTopicRoot: 'wattnow-v2',
  defaultBrokerId: 'local',
  mqttBrokers: {
    local: {
      id: 'local',
      name: 'Local lab broker',
      host: 'localhost',
      port: 9001,
      protocol: 'ws',
      path: '/mqtt',
      tls: {
        enabled: false,
      },
    },
    aws: {
      id: 'aws',
      name: 'AWS IoT',
      host: 'a34meqa8fa3qmd-ats.iot.eu-west-1.amazonaws.com',
      port: 443,
      protocol: 'wss',
      path: '/mqtt',
      tls: {
        enabled: true,
      },
      awsIot: {
        cognito: {
          identityPoolId: 'eu-west-1:2a3a9761-3d8f-44a2-8fb1-3ca57392529b',
          userPoolId: 'eu-west-1_gUzyqs5hN',
          userPoolClientId: '3c52a4gsnvp53aopg84b2dt96m',
          username: 'oussama_touati',
        },
      },
    },
  },
};

export const WATTNOW_CALIBRATION_CONFIG = new InjectionToken<Partial<WattnowCalibrationConfig>>(
  'WATTNOW_CALIBRATION_CONFIG',
);

/**
 * Resolves the effective config. Must run in an injection context
 * (service constructor or field initializer). Partial overrides are
 * merged over the built-in defaults.
 */
export function injectCalibrationConfig(): WattnowCalibrationConfig {
  const override = inject(WATTNOW_CALIBRATION_CONFIG, { optional: true });
  if (!override) {
    return DEFAULT_WATTNOW_CALIBRATION_CONFIG;
  }
  return { ...DEFAULT_WATTNOW_CALIBRATION_CONFIG, ...override };
}
