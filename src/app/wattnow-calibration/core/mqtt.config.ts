export type MqttBrowserProtocol = 'ws' | 'wss';

export interface MqttTlsConfig {
  enabled: boolean;
  ca?: string;
  clientCert?: string;
  clientKey?: string;
  notes?: string;
}

export interface MqttReconnectConfig {
  reconnectPeriodMs?: number;
  connectTimeoutMs?: number;
}

/**
 * SigV4 credentials source for AWS IoT Core WebSocket connections. The 443
 * WebSocket listener does not accept X.509 device certificates, so the
 * dashboard signs the upgrade URL with AWS credentials. Prefer the Cognito
 * Identity Pool (temporary credentials, nothing secret in this file); the
 * static IAM access key stays as a fallback for environments without a pool.
 * Never commit real secrets.
 */
export interface AwsIotCognitoConfig {
  /** Format: <region>:<uuid>, e.g. eu-west-1:12345678-90ab-cdef-1234-567890abcdef */
  identityPoolId: string;
  /** Optional User Pool sign-in. When present, the Identity Pool gets authenticated credentials. */
  userPoolId?: string;
  userPoolClientId?: string;
  username?: string;
}

export interface AwsIotCredentialsConfig {
  /** Derived from the endpoint host when omitted (e.g. eu-west-1). */
  region?: string;
  /** Preferred: temporary credentials from a Cognito Identity Pool. */
  cognito?: AwsIotCognitoConfig;
  /** Fallback: static IAM access key restricted to iot:Connect/Subscribe/Receive. */
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Only needed for manually-provided temporary (STS) credentials. */
  sessionToken?: string;
  /** Lifetime of each connection signature; defaults to 300 seconds. */
  signatureExpirySeconds?: number;
}

export interface MqttBrokerConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  protocol: MqttBrowserProtocol;
  path?: string;
  username?: string;
  password?: string;
  clientIdPrefix?: string;
  tls?: MqttTlsConfig;
  reconnect?: MqttReconnectConfig;
  awsIot?: AwsIotCredentialsConfig;
}

/**
 * MQTT topic helpers. The topic root is configurable per deployment —
 * services resolve it from WATTNOW_CALIBRATION_CONFIG (see dashboard-config.ts)
 * and pass it in; the parameter default keeps these usable standalone.
 */
export function dataTopic(sn: string, topicRoot = 'wattnow-v2'): string {
  return `${topicRoot}/data/${sn}`;
}

export function logTopic(sn: string, topicRoot = 'wattnow-v2'): string {
  return `${topicRoot}/log/${sn}`;
}

export function commandTopic(sn: string, topicRoot = 'wattnow-v2'): string {
  return `${topicRoot}/cmd/${sn}`;
}

export function topicsForDevice(sn: string, topicRoot = 'wattnow-v2'): string[] {
  return [dataTopic(sn, topicRoot), logTopic(sn, topicRoot)];
}
