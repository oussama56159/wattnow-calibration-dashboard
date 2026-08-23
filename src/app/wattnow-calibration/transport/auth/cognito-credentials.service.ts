import { Injectable } from '@angular/core';
import {
  CognitoIdentityClient,
  GetCredentialsForIdentityCommand,
  GetIdCommand,
} from '@aws-sdk/client-cognito-identity';
import * as AmazonCognitoIdentity from 'amazon-cognito-identity-js';
import { AwsCredentials } from './aws-sigv4';

interface CachedCognitoCredentials {
  credentials: AwsCredentials;
  expiresAt: number;
}

export interface CognitoUserPoolLogin {
  userPoolId: string;
  userPoolClientId: string;
  username: string;
  password: string;
}

/**
 * Fetches temporary AWS credentials from a Cognito Identity Pool for
 * SigV4-signing AWS IoT WebSocket connections. The pool hands out
 * short-lived credentials (typically one hour), so results are cached
 * per pool and refreshed one minute before expiry. Concurrent callers
 * share a single in-flight request.
 */
@Injectable({ providedIn: 'root' })
export class CognitoCredentialsService {
  private readonly cache = new Map<string, CachedCognitoCredentials>();
  private readonly inflight = new Map<string, Promise<AwsCredentials>>();

  async getCredentials(
    region: string,
    identityPoolId: string,
    login?: CognitoUserPoolLogin,
  ): Promise<AwsCredentials> {
    const cacheKey = `${region}:${identityPoolId}:${login?.username ?? 'unauthenticated'}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return cached.credentials;
    }

    const pending = this.inflight.get(cacheKey);
    if (pending) {
      return pending;
    }

    const request = this.fetchCredentials(region, identityPoolId, cacheKey, login);
    this.inflight.set(cacheKey, request);
    try {
      return await request;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }

  private async fetchCredentials(
    region: string,
    identityPoolId: string,
    cacheKey: string,
    login?: CognitoUserPoolLogin,
  ): Promise<AwsCredentials> {
    const client = new CognitoIdentityClient({ region });
    const logins = login ? await this.userPoolLogins(region, login) : undefined;

    const identity = await client.send(new GetIdCommand({ IdentityPoolId: identityPoolId, Logins: logins }));
    if (!identity.IdentityId) {
      throw new Error('Cognito returned no identity id for pool ' + identityPoolId);
    }

    const result = await client.send(
      new GetCredentialsForIdentityCommand({ IdentityId: identity.IdentityId, Logins: logins }),
    );
    const raw = result.Credentials;
    if (!raw?.AccessKeyId || !raw.SecretKey) {
      throw new Error('Cognito returned no credentials for pool ' + identityPoolId);
    }

    const credentials: AwsCredentials = {
      accessKeyId: raw.AccessKeyId,
      secretAccessKey: raw.SecretKey,
      sessionToken: raw.SessionToken,
    };
    this.cache.set(cacheKey, {
      credentials,
      expiresAt: raw.Expiration ? raw.Expiration.getTime() : Date.now() + 3_600_000,
    });
    return credentials;
  }

  private async userPoolLogins(
    region: string,
    login: CognitoUserPoolLogin,
  ): Promise<Record<string, string>> {
    const idToken = await this.authenticateUser(login);
    return {
      [`cognito-idp.${region}.amazonaws.com/${login.userPoolId}`]: idToken,
    };
  }

  private authenticateUser(login: CognitoUserPoolLogin): Promise<string> {
    const pool = new AmazonCognitoIdentity.CognitoUserPool({
      UserPoolId: login.userPoolId,
      ClientId: login.userPoolClientId,
    });
    const user = new AmazonCognitoIdentity.CognitoUser({ Username: login.username, Pool: pool });
    const details = new AmazonCognitoIdentity.AuthenticationDetails({
      Username: login.username,
      Password: login.password,
    });

    return new Promise((resolve, reject) => {
      user.authenticateUser(details, {
        onSuccess: (session) => resolve(session.getIdToken().getJwtToken()),
        newPasswordRequired: () => reject(new Error('Cognito requires a new password before this user can connect.')),
        onFailure: (error) => reject(error),
      });
    });
  }
}
