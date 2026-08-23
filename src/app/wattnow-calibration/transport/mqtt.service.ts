import { Injectable, inject, signal } from '@angular/core';
import mqtt, { IClientOptions, MqttClient } from 'mqtt';
import { Subject } from 'rxjs';
import { WattnowCalibrationConfig, injectCalibrationConfig } from '../core/dashboard-config';
import { CalibrationLoginProvider } from '../core/login-provider';
import { BrokerConnectionState } from '../core/telemetry.model';
import {
  AwsCredentials,
  awsIotRegionFromHost,
  signAwsIotWebSocketUrl,
} from './auth/aws-sigv4';
import { CognitoCredentialsService, CognitoUserPoolLogin } from './auth/cognito-credentials.service';
import {
  AwsIotCredentialsConfig,
  MqttBrokerConfig,
  commandTopic,
  dataTopic,
  logTopic,
  topicsForDevice,
} from '../core/mqtt.config';

export interface MqttIncomingMessage {
  topic: string;
  payloadText: string;
  receivedAt: number;
  brokerId: string;
}

export interface MqttErrorEvent {
  message: string;
  detail?: unknown;
  createdAt: number;
}

@Injectable({ providedIn: 'root' })
export class MqttService {
  private readonly config: WattnowCalibrationConfig = injectCalibrationConfig();
  private readonly loginProvider = inject(CalibrationLoginProvider);
  private client: MqttClient | undefined;
  private readonly selectedBrokerIdState = signal(this.config.defaultBrokerId);
  private readonly connectionState = signal<BrokerConnectionState>('Disconnected');
  private readonly activeDeviceSns = new Set<string>();
  private readonly activeTopics = new Set<string>();
  private readonly cognitoLogins = new Map<string, { username: string; password: string }>();
  private readonly messagesSubject = new Subject<MqttIncomingMessage>();
  private readonly errorsSubject = new Subject<MqttErrorEvent>();
  private awsCredentials: AwsCredentials | undefined;
  private awsSigningContext: { broker: MqttBrokerConfig; region: string } | undefined;

  constructor(private readonly cognitoCredentials: CognitoCredentialsService) {}

  readonly messages$ = this.messagesSubject.asObservable();
  readonly errors$ = this.errorsSubject.asObservable();
  readonly connectionStateSignal = this.connectionState.asReadonly();
  readonly selectedBrokerId = this.selectedBrokerIdState.asReadonly();

  get brokerProfiles(): MqttBrokerConfig[] {
    return Object.values(this.config.mqttBrokers);
  }

  selectedBroker(): MqttBrokerConfig {
    return this.brokerById(this.selectedBrokerIdState());
  }

  private brokerById(id: string): MqttBrokerConfig {
    return this.config.mqttBrokers[id] ?? this.config.mqttBrokers[this.config.defaultBrokerId];
  }

  setCognitoLogin(brokerId: string, username: string, password: string): void {
    this.cognitoLogins.set(brokerId, { username, password });
    this.awsCredentials = undefined;
  }

  async selectBroker(brokerId: string): Promise<void> {
    if (brokerId === this.selectedBrokerIdState()) {
      return this.connect();
    }

    const snsToRestore = [...this.activeDeviceSns];
    await this.disconnect();
    this.selectedBrokerIdState.set(brokerId);
    snsToRestore.forEach((sn) => this.activeDeviceSns.add(sn));
    if (
      this.needsUserPoolLogin(this.selectedBroker()) &&
      !this.cognitoLogins.has(brokerId) &&
      !this.loginProvider.getLogin()
    ) {
      return;
    }
    await this.connect();
    await this.restoreDeviceSubscriptions();
  }

  async connect(): Promise<void> {
    if (this.client && this.connectionState() === 'Connected') {
      return;
    }

    const broker = this.selectedBroker();
    this.connectionState.set('Connecting');
    this.warnAboutBrowserCertificates(broker);

    const options: IClientOptions = {
      clientId: `${broker.clientIdPrefix ?? 'wattnow-dashboard'}-${crypto.randomUUID()}`,
      username: broker.username,
      password: broker.password,
      reconnectPeriod: broker.reconnect?.reconnectPeriodMs,
      connectTimeout: broker.reconnect?.connectTimeoutMs,
    };

    const readyToConnect = await this.applyAwsIotSigning(broker, options);
    if (!readyToConnect) {
      this.connectionState.set('Error');
      return;
    }

    const url = `${broker.protocol}://${broker.host}:${broker.port}${broker.path ?? ''}`;
    this.client = mqtt.connect(url, options);
    this.bindClientEvents(this.client, broker.id);
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.activeTopics.clear();
    this.awsSigningContext = undefined;

    if (!client) {
      this.connectionState.set('Disconnected');
      return;
    }

    await new Promise<void>((resolve) => client.end(false, {}, () => resolve()));
    this.connectionState.set('Disconnected');
  }

  async subscribe(topic: string): Promise<void> {
    if (!this.client || this.connectionState() !== 'Connected') {
      this.emitError(`Cannot subscribe to ${topic}: broker is not connected.`);
      return;
    }

    await new Promise<void>((resolve) => {
      this.client?.subscribe(topic, (error) => {
        if (error) {
          this.emitError(`Subscription failed for ${topic}.`, error);
          return resolve();
        }

        this.activeTopics.add(topic);
        resolve();
      });
    });
  }

  async unsubscribe(topic: string): Promise<void> {
    this.activeTopics.delete(topic);

    if (!this.client || this.connectionState() !== 'Connected') {
      return;
    }

    await new Promise<void>((resolve) => {
      this.client?.unsubscribe(topic, (error) => {
        if (error) {
          this.emitError(`Unsubscribe failed for ${topic}.`, error);
        }
        resolve();
      });
    });
  }

  async subscribeToDevice(sn: string): Promise<void> {
    this.activeDeviceSns.add(sn);

    if (this.connectionState() !== 'Connected') {
      return;
    }

    await Promise.all(this.topicsFor(sn).map((topic) => this.subscribe(topic)));
  }

  async unsubscribeFromDevice(sn: string): Promise<void> {
    this.activeDeviceSns.delete(sn);
    await Promise.all(this.topicsFor(sn).map((topic) => this.unsubscribe(topic)));
  }

  async publish(topic: string, payload: unknown): Promise<boolean> {
    if (!this.client || this.connectionState() !== 'Connected') {
      this.emitError(`Cannot publish to ${topic}: broker is not connected.`);
      return false;
    }

    const payloadText = JSON.stringify(payload);

    return new Promise<boolean>((resolve) => {
      this.client?.publish(topic, payloadText, (error) => {
        if (error) {
          this.emitError(`Publish failed for ${topic}.`, error);
          return resolve(false);
        }
        resolve(true);
      });
    });
  }

  commandTopic(sn: string): string {
    return commandTopic(sn, this.config.mqttTopicRoot);
  }

  dataTopic(sn: string): string {
    return dataTopic(sn, this.config.mqttTopicRoot);
  }

  logTopic(sn: string): string {
    return logTopic(sn, this.config.mqttTopicRoot);
  }

  private topicsFor(sn: string): string[] {
    return topicsForDevice(sn, this.config.mqttTopicRoot);
  }

  private bindClientEvents(client: MqttClient, brokerId: string): void {
    client.on('connect', () => {
      this.connectionState.set('Connected');
      void this.restoreDeviceSubscriptions();
    });

    client.on('reconnect', () => {
      this.connectionState.set('Reconnecting');
      void this.refreshAwsCredentials();
    });

    client.on('close', () => {
      if (this.connectionState() !== 'Disconnected') {
        this.connectionState.set('Disconnected');
      }
    });

    client.on('error', (error) => {
      this.connectionState.set('Error');
      this.emitError('MQTT connection error.', error);
    });

    client.on('message', (topic, payload) => {
      this.messagesSubject.next({
        topic,
        payloadText: payload.toString(),
        receivedAt: Date.now(),
        brokerId,
      });
    });
  }

  private async restoreDeviceSubscriptions(): Promise<void> {
    const topics = [...this.activeDeviceSns].flatMap((sn) => this.topicsFor(sn));
    await Promise.all(topics.map((topic) => this.subscribe(topic)));
  }

  private warnAboutBrowserCertificates(broker: MqttBrokerConfig): void {
    if (broker.tls?.clientCert || broker.tls?.clientKey) {
      this.emitError(
        'This broker profile references client certificates. Do not put private keys in Angular source; confirm Wattnow auth requirements first.',
      );
    }
  }

  /**
   * AWS IoT Core WebSocket connections authenticate with SigV4-signed URLs
   * (the listener never requests the X.509 device certificate). The signer
   * runs inside transformWsUrl so every reconnect attempt gets a fresh
   * signature before the previous one expires.
   */
  private async applyAwsIotSigning(broker: MqttBrokerConfig, options: IClientOptions): Promise<boolean> {
    const awsIot = broker.awsIot;
    if (!awsIot) {
      return true;
    }

    const region = awsIot.region ?? awsIotRegionFromHost(broker.host);
    if (!region) {
      this.emitError(
        `Cannot derive an AWS region from "${broker.host}". Set awsIot.region explicitly in mqtt.config.ts.`,
      );
      return false;
    }

    const credentials = await this.resolveAwsCredentials(broker, region);
    if (!credentials) {
      return false;
    }

    this.awsCredentials = credentials;
    this.awsSigningContext = { broker, region };
    options.transformWsUrl = (url: string) =>
      signAwsIotWebSocketUrl(
        url,
        region,
        this.awsCredentials ?? credentials,
        awsIot.signatureExpirySeconds,
      );
    return true;
  }

  private async resolveAwsCredentials(
    broker: MqttBrokerConfig,
    region: string,
  ): Promise<AwsCredentials | undefined> {
    const awsIot = broker.awsIot as AwsIotCredentialsConfig;

    if (awsIot.cognito) {
      if (this.isPlaceholder(awsIot.cognito.identityPoolId)) {
        this.emitError(
          `Broker "${broker.name}" still holds the placeholder Cognito identity pool id. Ask Wattnow for the Identity Pool ID and fill it in mqtt.config.ts.`,
        );
        return undefined;
      }
      try {
        const userPoolLogin = this.loginForBroker(broker);
        return await this.cognitoCredentials.getCredentials(
          region,
          awsIot.cognito.identityPoolId,
          userPoolLogin,
        );
      } catch (error) {
        this.emitError(`Failed to fetch Cognito credentials for "${broker.name}".`, error);
        return undefined;
      }
    }

    if (awsIot.accessKeyId && awsIot.secretAccessKey) {
      if (this.isPlaceholder(awsIot.accessKeyId) || this.isPlaceholder(awsIot.secretAccessKey)) {
        this.emitError(
          `Broker "${broker.name}" still holds placeholder AWS credentials. Fill the Cognito identity pool id in mqtt.config.ts.`,
        );
        return undefined;
      }
      return {
        accessKeyId: awsIot.accessKeyId,
        secretAccessKey: awsIot.secretAccessKey,
        sessionToken: awsIot.sessionToken,
      };
    }

    this.emitError(
      `Broker "${broker.name}" has no AWS credentials configured. Set awsIot.cognito.identityPoolId in mqtt.config.ts.`,
    );
    return undefined;
  }

  private loginForBroker(broker: MqttBrokerConfig): CognitoUserPoolLogin | undefined {
    const cognito = broker.awsIot?.cognito;
    if (!cognito?.userPoolId || !cognito.userPoolClientId) {
      return undefined;
    }

    // A host app that already logged the user in hands us the session here;
    // otherwise fall back to the dashboard's own login fields.
    const externalLogin = this.loginProvider.getLogin();
    if (externalLogin) {
      return externalLogin;
    }

    const entered = this.cognitoLogins.get(broker.id);
    const username = entered?.username || cognito.username;
    if (!username || !entered?.password) {
      throw new Error(`Enter the Cognito username and password for "${broker.name}".`);
    }

    return {
      userPoolId: cognito.userPoolId,
      userPoolClientId: cognito.userPoolClientId,
      username,
      password: entered.password,
    };
  }

  private needsUserPoolLogin(broker: MqttBrokerConfig): boolean {
    const cognito = broker.awsIot?.cognito;
    return !!cognito?.userPoolId && !!cognito.userPoolClientId;
  }

  /**
   * Keeps temporary Cognito credentials fresh across long-lived sessions.
   * mqtt.js re-runs transformWsUrl on every reconnect, so refreshed
   * credentials are picked up automatically; the credentials service only
   * hits Cognito again shortly before expiry.
   */
  private async refreshAwsCredentials(): Promise<void> {
    const context = this.awsSigningContext;
    const cognito = context?.broker.awsIot?.cognito;
    if (!context || !cognito) {
      return;
    }

    try {
      this.awsCredentials = await this.cognitoCredentials.getCredentials(
        context.region,
        cognito.identityPoolId,
        this.loginForBroker(context.broker),
      );
    } catch {
      // Keep the previous credentials; the next reconnect retries.
    }
  }

  private isPlaceholder(value: string): boolean {
    return value.startsWith('REPLACE_WITH_');
  }

  private emitError(message: string, detail?: unknown): void {
    const detailText = this.errorDetailText(detail);
    this.errorsSubject.next({
      message: detailText ? `${message} ${detailText}` : message,
      detail,
      createdAt: Date.now(),
    });
  }

  private errorDetailText(detail: unknown): string {
    if (!detail) {
      return '';
    }

    if (detail instanceof Error) {
      const name = detail.name && detail.name !== 'Error' ? `${detail.name}: ` : '';
      const aws = detail as {
        $metadata?: { httpStatusCode?: number; requestId?: string };
        code?: unknown;
      };
      const code = typeof aws.code === 'string' && aws.code !== detail.name ? ` code=${aws.code}` : '';
      const meta = aws.$metadata?.httpStatusCode
        ? ` [HTTP ${aws.$metadata.httpStatusCode}${aws.$metadata.requestId ? `, request ${aws.$metadata.requestId}` : ''}]`
        : '';
      return `(${name}${detail.message}${code})${meta}`;
    }

    if (typeof detail === 'string') {
      return `(${detail})`;
    }

    if (typeof detail === 'object') {
      const maybeError = detail as { name?: unknown; message?: unknown; code?: unknown };
      const parts = [maybeError.code, maybeError.name, maybeError.message]
        .filter((part): part is string | number => typeof part === 'string' || typeof part === 'number')
        .map(String);
      if (parts.length) {
        return `(${parts.join(': ')})`;
      }
    }

    return '';
  }
}
