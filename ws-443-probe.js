/**
 * Isolation test: plain ws (no mqtt.js) WebSocket upgrade to AWS IoT 443
 * with client cert/key attached. If this fails, the ws layer is the
 * culprit; if it opens, the problem is how mqtt.js passes options.
 */
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const HOST = 'a34meqa8fa3qmd-ats.iot.eu-west-1.amazonaws.com';
const dir = process.argv[2];

function findFile(suffix) {
  const match = fs
    .readdirSync(dir)
    .find((name) => name.toLowerCase().endsWith(suffix));
  return path.join(dir, match);
}

const cert = fs.readFileSync(findFile('-certificate.pem.crt'));
const key = fs.readFileSync(findFile('-private.pem.key'));

const url = `wss://${HOST}:443/mqtt`;
console.log('Opening raw WebSocket to ' + url);

const socket = new WebSocket(url, ['mqtt'], {
  cert,
  key,
  rejectUnauthorized: true,
  handshakeTimeout: 10000,
});

socket.on('open', () => {
  console.log('WEBSOCKET OPEN - ws layer works with client cert');
  socket.close();
  setTimeout(() => process.exit(0), 200);
});

socket.on('unexpected-response', (req, res) => {
  console.log('UNEXPECTED RESPONSE: HTTP ' + res.statusCode);
  process.exit(1);
});

socket.on('error', (err) => {
  console.log('WEBSOCKET ERROR: ' + err.message);
  process.exit(1);
});
