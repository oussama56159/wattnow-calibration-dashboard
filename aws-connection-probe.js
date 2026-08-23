/**
 * Diagnostic probe for the AWS IoT Core connection.
 * Uses TLS client certificates ONLY if the CERT_DIR environment variable is set.
 * It prints connection outcomes, never key material.
 *
 * Usage:
 *   node aws-connection-probe.js                      (no certs - tests endpoint reachability)
 *   $env:CERT_DIR = 'C:\path\to\certs'; node aws-connection-probe.js
 */
const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');

const HOST = 'a34meqa8fa3qmd-ats.iot.eu-west-1.amazonaws.com';
const CERT_DIR = process.env.CERT_DIR || process.argv[2];

function findFile(dir, suffix) {
  if (!dir) return undefined;
  const match = fs
    .readdirSync(dir)
    .find((name) => name.toLowerCase().endsWith(suffix));
  return match ? path.join(dir, match) : undefined;
}

const options = {
  clientId: `wattnow-probe-${Date.now()}`,
  connectTimeout: 10000,
  reconnectPeriod: 0,
  rejectUnauthorized: true,
};

if (CERT_DIR) {
  const certPath = findFile(CERT_DIR, '-certificate.pem.crt');
  const keyPath = findFile(CERT_DIR, '-private.pem.key');
  if (!certPath || !keyPath) {
    console.log('CERT_DIR set but files not found. Expected: *-certificate.pem.crt and *-private.pem.key');
    process.exit(1);
  }
  options.cert = fs.readFileSync(certPath);
  options.key = fs.readFileSync(keyPath);
  console.log(`[probe] Using client certificate files found in: ${CERT_DIR}`);
} else {
  console.log('[probe] No CERT_DIR set - connecting WITHOUT client certificate (expected to be rejected by AWS).');
}

console.log(`[probe] Connecting to mqtts://${HOST}:8883 ...`);

const client = mqtt.connect(`mqtts://${HOST}:8883`, options);

const timer = setTimeout(() => {
  console.log('[probe] TIMEOUT after 12s - no connect/close event. Likely a network/firewall block on 8883.');
  process.exit(2);
}, 12000);

client.on('connect', () => {
  clearTimeout(timer);
  console.log('[probe] SUCCESS: broker accepted the connection. TLS + certificate are valid.');
  console.log('[probe] Now testing subscribe to wattnow-v2/data/# ...');
  client.subscribe('wattnow-v2/data/#', (err) => {
    if (err) {
      console.log(`[probe] SUBSCRIBE DENIED: ${err.message}`);
      console.log('[probe] => Certificate connects fine, but its AWS policy does not allow this topic. Ask Wattnow to fix the policy.');
    } else {
      console.log('[probe] SUBSCRIBE OK - policy allows wattnow-v2/data/#. Browser connection should work too.');
    }
    client.end();
    process.exit(0);
  });
});

client.on('error', (err) => {
  console.log(`[probe] ERROR event: ${err.message}`);
});

client.on('close', () => {
  clearTimeout(timer);
  if (CERT_DIR) {
    console.log('[probe] Connection CLOSED without connect. Possible causes:');
    console.log('  1. Certificate is INACTIVE or not registered in their AWS IoT account');
    console.log('  2. Private key does not match the certificate');
    console.log('  3. AWS policy has no iot:Connect permission');
  } else {
    console.log('[probe] Connection CLOSED as expected (no certificate presented).');
    console.log('[probe] => Endpoint is reachable and enforcing mTLS. Your cert files are the next check.');
  }
  process.exit(CERT_DIR ? 3 : 0);
});
