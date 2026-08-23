/**
 * Diagnostic probe: connect to AWS IoT over WebSocket (wss, port 443)
 * exactly like the browser does, but from Node so we can attach certs.
 * Proves whether the WSS endpoint accepts the client certificate.
 * Prints outcomes only - never key material.
 *
 * Usage: node wss-443-probe.js C:\path\to\certs
 */
const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const WebSocket = require('ws');

const HOST = 'a34meqa8fa3qmd-ats.iot.eu-west-1.amazonaws.com';
const CERT_DIR = process.argv[2];
// argv[3]: MQTT protocol version to test (4 = 3.1.1, 5 = MQTT 5). Default 5.
const PROTO_VERSION = Number(process.argv[3] || 5);

function findFile(dir, suffix) {
  const match = fs
    .readdirSync(dir)
    .find((name) => name.toLowerCase().endsWith(suffix));
  return match ? path.join(dir, match) : undefined;
}

const options = {
  clientId: `wattnow-wss-probe-${Date.now()}`,
  connectTimeout: 10000,
  reconnectPeriod: 0,
  rejectUnauthorized: true,
  protocolVersion: PROTO_VERSION,
  protocolId: PROTO_VERSION === 5 ? 'MQTT' : 'MQTT',
};
console.log('Testing MQTT protocol version: ' + PROTO_VERSION);

if (CERT_DIR) {
  const certPath = findFile(CERT_DIR, '-certificate.pem.crt');
  const keyPath = findFile(CERT_DIR, '-private.pem.key');
  if (!certPath || !keyPath) {
    console.error('Cert/key not found in ' + CERT_DIR);
    process.exit(2);
  }
  options.cert = fs.readFileSync(certPath);
  options.key = fs.readFileSync(keyPath);
  console.log('Using cert: ' + path.basename(certPath));

  // Instrumented WebSocket factory: log every lifecycle event so we can
  // see whether the upgrade opens and why it closes.
  options.createWebsocket = (url, protocols) => {
    console.log('[ws] creating WebSocket ' + url);
    const s = new WebSocket(url, protocols, {
      cert: options.cert,
      key: options.key,
      rejectUnauthorized: true,
      handshakeTimeout: 10000,
    });
    s.on('open', () => console.log('[ws] OPEN at +' + (Date.now() - t0) + 'ms (upgrade succeeded)'));
    s.on('close', (code, reason) =>
      console.log('[ws] CLOSE at +' + (Date.now() - t0) + 'ms code=' + code + ' reason=' + (reason ? reason.toString() : '(none)')),
    );
    s.on('error', (e) => console.log('[ws] ERROR ' + e.message));
    s.on('unexpected-response', (_req, res) =>
      console.log('[ws] UNEXPECTED HTTP RESPONSE: ' + res.statusCode),
    );
    return s;
  };
} else {
  console.error('No cert dir given - aborting (this probe needs certs).');
  process.exit(2);
}

const url = `wss://${HOST}:443/mqtt`;
console.log('Connecting to ' + url + ' ...');
const t0 = Date.now();

const client = mqtt.connect(url, options);

function done(code) {
  // Give Windows stdout time to flush before exiting.
  setTimeout(() => process.exit(code), 300);
}

client.on('connect', () => {
  console.log('SUCCESS: WSS 443 accepted the certificate, MQTT CONNECT OK');
  client.subscribe('wattnow-v2/data/#', (err) => {
    if (err) {
      console.log('Subscribe denied: ' + err.message);
    } else {
      console.log('Subscribe to wattnow-v2/data/# OK');
    }
    client.end();
    done(0);
  });
});

client.on('error', (err) => {
  console.log('FAILED (error event): ' + err.message);
});

client.on('close', () => {
  console.log('Socket closed');
  done(1);
});
