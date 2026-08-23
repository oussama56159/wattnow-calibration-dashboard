/**
 * Probe: authenticated Cognito flow, end-to-end.
 * Usage: node cognito-auth-probe.js <username> <password>
 * The password is read from the command line at run time; this file is
 * meant to be deleted after use. Prints metadata only, never secrets.
 *
 * Chain: User Pool SRP login -> ID token -> Identity Pool credentials
 *        -> SigV4-signed WebSocket -> AWS IoT connect + subscribe.
 */
const crypto = require('crypto');
const AmazonCognitoIdentity = require('amazon-cognito-identity-js');
const {
  CognitoIdentityClient,
  GetIdCommand,
  GetCredentialsForIdentityCommand,
} = require('@aws-sdk/client-cognito-identity');
const mqtt = require('mqtt');

const REGION = 'eu-west-1';
const USER_POOL_ID = 'eu-west-1_gUzyqs5hN';
const CLIENT_ID = '3c52a4gsnvp53aopg84b2dt96m';
const IDENTITY_POOL_ID = 'eu-west-1:2a3a9761-3d8f-44a2-8fb1-3ca57392529b';
const HOST = 'a34meqa8fa3qmd-ats.iot.eu-west-1.amazonaws.com';
const SERVICE = 'iotdevicegateway';

const USERNAME = process.argv[2];
const PASSWORD = process.argv[3];
if (!USERNAME || !PASSWORD) {
  console.error('Usage: node cognito-auth-probe.js <username> <password>');
  process.exit(2);
}

const enc = (s) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

function signUrl(rawUrl, creds) {
  const url = new URL(rawUrl);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const scope = `${amzDate.slice(0, 8)}/${REGION}/${SERVICE}/aws4_request`;
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${creds.AccessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': '300',
    'X-Amz-SignedHeaders': 'host',
  };
  if (creds.SessionToken) params['X-Amz-Security-Token'] = creds.SessionToken;
  const cq = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&');
  const cr = ['GET', url.pathname, cq, `host:${url.host}\n`, 'host'].join('\n');
  const sts = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(cr).digest('hex'),
  ].join('\n');
  let key = crypto.createHmac('sha256', 'AWS4' + creds.SecretKey).update(amzDate.slice(0, 8)).digest();
  key = crypto.createHmac('sha256', key).update(REGION).digest();
  key = crypto.createHmac('sha256', key).update(SERVICE).digest();
  key = crypto.createHmac('sha256', key).update('aws4_request').digest();
  const signature = crypto.createHmac('sha256', key).update(sts).digest('hex');
  url.search = '';
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('X-Amz-Signature', signature);
  return url.toString();
}

async function exchangeForIotCredentials(idToken) {
  const provider = `cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}`;
  const logins = { [provider]: idToken };
  const client = new CognitoIdentityClient({ region: REGION });
  const identity = await client.send(
    new GetIdCommand({ IdentityPoolId: IDENTITY_POOL_ID, Logins: logins }),
  );
  console.log('[2] Identity OK ->', identity.IdentityId);
  const result = await client.send(
    new GetCredentialsForIdentityCommand({ IdentityId: identity.IdentityId, Logins: logins }),
  );
  console.log('[3] Credentials OK -> expires:', result.Credentials.Expiration);
  return result.Credentials;
}

function connectToIot(creds) {
  const url = signUrl(`wss://${HOST}:443/mqtt`, creds);
  console.log('[4] Connecting to AWS IoT with SigV4-signed URL ...');
  const c = mqtt.connect(url, {
    clientId: `wattnow-auth-probe-${Date.now()}`,
    connectTimeout: 10000,
    reconnectPeriod: 0,
  });
  c.on('connect', () => {
    console.log('    MQTT CONNECT OK');
    c.subscribe('wattnow-v2/data/#', (err) => {
      if (err) {
        console.log('    Subscribe DENIED:', err.message, '(identity pool role policy too narrow?)');
      } else {
        console.log('    Subscribe OK -> FULL END-TO-END SUCCESS WITH LOGIN');
      }
      c.end();
      setTimeout(() => process.exit(err ? 1 : 0), 300);
    });
  });
  c.on('error', (e) => {
    console.log('    MQTT FAILED:', e.message);
    setTimeout(() => process.exit(1), 300);
  });
}

const pool = new AmazonCognitoIdentity.CognitoUserPool({
  UserPoolId: USER_POOL_ID,
  ClientId: CLIENT_ID,
});
const user = new AmazonCognitoIdentity.CognitoUser({ Username: USERNAME, Pool: pool });
const details = new AmazonCognitoIdentity.AuthenticationDetails({
  Username: USERNAME,
  Password: PASSWORD,
});

console.log('[1] Signing in to the User Pool (SRP) ...');
user.authenticateUser(details, {
  onSuccess: async (session) => {
    console.log('    Login OK');
    try {
      const creds = await exchangeForIotCredentials(session.getIdToken().getJwtToken());
      connectToIot(creds);
    } catch (e) {
      console.log('FAILED at Identity Pool:', e.name, '-', e.message);
      process.exit(1);
    }
  },
  newPasswordRequired: () => {
    console.log('    Cognito demands a password change on first login (expected for hand-created accounts).');
    console.log('    LOGIN WORKS - the dashboard will need a "set new password" step.');
    process.exit(3);
  },
  onFailure: (err) => {
    console.log('    LOGIN FAILED:', err.name || 'Error', '-', err.message);
    process.exit(1);
  },
});
