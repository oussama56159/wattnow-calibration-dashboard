/**
 * Prints the RAW error object returned by AWS Cognito, unmodified,
 * as JSON. Usage: node aws-raw-error.js <username> <password>
 */
const AmazonCognitoIdentity = require('amazon-cognito-identity-js');
const {
  CognitoIdentityClient,
  GetIdCommand,
  GetCredentialsForIdentityCommand,
} = require('@aws-sdk/client-cognito-identity');

const REGION = 'eu-west-1';
const USER_POOL_ID = 'eu-west-1_gUzyqs5hN';
const CLIENT_ID = '3c52a4gsnvp53aopg84b2dt96m';
const IDENTITY_POOL_ID = 'eu-west-1:2a3a9761-3d8f-44a2-8fb1-3ca57392529b';
const USERNAME = process.argv[2];
const PASSWORD = process.argv[3];

const pool = new AmazonCognitoIdentity.CognitoUserPool({
  UserPoolId: USER_POOL_ID,
  ClientId: CLIENT_ID,
});
const user = new AmazonCognitoIdentity.CognitoUser({ Username: USERNAME, Pool: pool });
const details = new AmazonCognitoIdentity.AuthenticationDetails({
  Username: USERNAME,
  Password: PASSWORD,
});

user.authenticateUser(details, {
  onSuccess: async (session) => {
    const logins = {
      [`cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}`]: session.getIdToken().getJwtToken(),
    };
    const client = new CognitoIdentityClient({ region: REGION });
    const identity = await client.send(
      new GetIdCommand({ IdentityPoolId: IDENTITY_POOL_ID, Logins: logins }),
    );
    try {
      await client.send(
        new GetCredentialsForIdentityCommand({ IdentityId: identity.IdentityId, Logins: logins }),
      );
      console.log('SUCCESS - no error this time');
    } catch (err) {
      console.log('RAW RESPONSE FROM AWS (GetCredentialsForIdentity):');
      console.log(JSON.stringify(err, Object.getOwnPropertyNames(err), 2));
    }
    process.exit(0);
  },
  onFailure: (err) => {
    console.log('LOGIN FAILED:', err.message);
    process.exit(1);
  },
});
