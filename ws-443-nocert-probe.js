/**
 * Diagnostic: connect to AWS IoT 443 WSS WITHOUT a client certificate.
 * Compares the failure mode with the cert-present run:
 *  - TLS fails          -> server demands a cert (normal)
 *  - TLS+WS open, MQTT refused -> server has an alternative auth path
 *    (custom authorizer / SigV4), i.e. it is NOT using X.509 on WSS.
 */
const WebSocket = require('ws');

const HOST = 'a34meqa8fa3qmd-ats.iot.eu-west-1.amazonaws.com';
const url = `wss://${HOST}:443/mqtt`;
console.log('Opening WebSocket WITHOUT client cert: ' + url);

const socket = new WebSocket(url, ['mqtt'], {
  rejectUnauthorized: true,
  handshakeTimeout: 10000,
});

socket.on('open', () => {
  console.log('WS OPEN without cert - TLS did not require a client certificate');
  socket.close();
  setTimeout(() => process.exit(0), 200);
});

socket.on('unexpected-response', (_req, res) => {
  console.log('HTTP response instead of upgrade: ' + res.statusCode);
  process.exit(1);
});

socket.on('error', (err) => {
  console.log('FAILED without cert: ' + err.message);
  process.exit(1);
});
