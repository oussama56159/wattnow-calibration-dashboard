/**
 * AWS Signature Version 4 query-string signer for the AWS IoT Core
 * WebSocket endpoint (wss://...:443/mqtt).
 *
 * Why this exists: AWS IoT never requests an X.509 client certificate on
 * its 443 WebSocket listener, so browsers cannot authenticate with the
 * device certificates. Browser connections use SigV4 instead - the upgrade
 * URL carries X-Amz-* query parameters signed with a restricted IAM access
 * key (iot:Connect / iot:Subscribe / iot:Receive only).
 *
 * mqtt.js invokes transformWsUrl synchronously on every (re)connect, which
 * is why this implementation is fully synchronous (hand-rolled SHA-256 /
 * HMAC-SHA256, no Web Crypto) and dependency-free. Re-signing on every
 * reconnect also keeps signatures from expiring mid-session.
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * SigV4 service name for MQTT over WebSocket. AWS IoT Core documentation
 * mandates 'iotdevicegateway' here (not 'iot' - that is the API service).
 */
const SIGV4_SERVICE = 'iotdevicegateway';

/** Extracts the region from an ATS endpoint host, e.g. eu-west-1. */
export function awsIotRegionFromHost(host: string): string | undefined {
  return host.match(/\.iot\.([a-z0-9-]+)\.amazonaws\.com$/)?.[1];
}

export function signAwsIotWebSocketUrl(
  rawUrl: string,
  region: string,
  credentials: AwsCredentials,
  expiresSeconds = 300,
  now: Date = new Date(),
): string {
  const url = new URL(rawUrl);
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${region}/${SIGV4_SERVICE}/aws4_request`;

  // Only 'host' is signed (standard presigned-URL convention). If AWS ever
  // rejects this with a signature mismatch, also sign 'sec-websocket-protocol'
  // (mqtt.js connects with the 'mqtt' subprotocol) in both places below.
  const signedHeaders = 'host';

  const params: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${credentials.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  if (credentials.sessionToken) {
    params['X-Amz-Security-Token'] = credentials.sessionToken;
  }

  const canonicalQuery = Object.keys(params)
    .sort()
    .map((key) => `${uriEncode(key)}=${uriEncode(params[key])}`)
    .join('&');
  const canonicalHeaders = `host:${url.host}\n`;
  // Presigned-URL variant: no payload hash line after the signed headers.
  const canonicalRequest = [
    'GET',
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    toHex(sha256(toBytes(canonicalRequest))),
  ].join('\n');

  const kDate = hmacSha256(toBytes(`AWS4${credentials.secretAccessKey}`), toBytes(dateStamp));
  const kRegion = hmacSha256(kDate, toBytes(region));
  const kService = hmacSha256(kRegion, toBytes(SIGV4_SERVICE));
  const kSigning = hmacSha256(kService, toBytes('aws4_request'));
  const signature = toHex(hmacSha256(kSigning, toBytes(stringToSign)));

  url.search = '';
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  url.searchParams.set('X-Amz-Signature', signature);
  return url.toString();
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** RFC 3986 encoding (encodeURIComponent leaves !'()* untouched). */
function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function toBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

// --- SHA-256 / HMAC-SHA256 (FIPS 180-4), synchronous for transformWsUrl ---

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

function sha256(input: Uint8Array): Uint8Array {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  const length = input.length;
  const padded = new Uint8Array((((length + 8) >> 6) << 6) + 64);
  padded.set(input);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((length * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (length * 8) >>> 0);

  const w = new Uint32Array(64);
  for (let block = 0; block < padded.length; block += 64) {
    for (let t = 0; t < 16; t += 1) {
      w[t] = view.getUint32(block + t * 4);
    }
    for (let t = 16; t < 64; t += 1) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let t = 0; t < 64; t += 1) {
      const bigS1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + bigS1 + ch + SHA256_K[t] + w[t]) >>> 0;
      const bigS0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (bigS0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) {
    outView.setUint32(i * 4, h[i]);
  }
  return out;
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  let normalized = key;
  if (normalized.length > 64) {
    normalized = sha256(normalized);
  }

  const inner = new Uint8Array(64).fill(0x36);
  const outer = new Uint8Array(64).fill(0x5c);
  for (let i = 0; i < normalized.length; i += 1) {
    inner[i] ^= normalized[i];
    outer[i] ^= normalized[i];
  }

  const innerHash = sha256(concat(outer, sha256(concat(inner, data))));
  return innerHash;
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
  const result = new Uint8Array(first.length + second.length);
  result.set(first, 0);
  result.set(second, first.length);
  return result;
}
