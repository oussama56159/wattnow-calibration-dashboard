# Wattnow Calibration Dashboard

Angular 22 frontend for the Wattnow **5-SN calibration bench**: it connects over MQTT (browser WebSocket), drives the calibration workflow of up to five energy analyzers at once, and records their telemetry.

![Dashboard](dashborad.png)

## Overview

- Pure frontend app (no backend): the browser talks MQTT directly to the broker — a local Mosquitto for the lab, or AWS IoT Core (Cognito + SigV4 over WSS) for production.
- Subscribes per device, sends calibration commands, enforces safety gates, and exports captured data.
- All broker connection details live in one place (`core/dashboard-config.ts`, overridable per deployment) — the UI never changes when switching environments.

## Architecture — layer split

Everything lives in `src/app/wattnow-calibration/`, organized into six layers with strict one-way dependencies (`ui → workflow → state → transport → domain → core`):

```
wattnow-calibration/
├── core/        # Shared vocabulary — no logic dependencies
│   ├── telemetry.model.ts   # All types: DeviceSnapshot, readings, states, DataFrameEntry
│   ├── mqtt.config.ts       # Broker profile types + topic helpers (data/log/cmd)
│   ├── dashboard-config.ts  # WATTNOW_CALIBRATION_CONFIG token + built-in defaults
│   ├── login-provider.ts    # CalibrationLoginProvider hook for host-app logins
│   └── sn-rules.ts          # SN format, families, topic→SN parsing
├── domain/      # PURE business rules — no Angular, no MQTT, fully unit-testable
│   ├── safety-ranges.ts     # All safety limits per CT group, status & reason evaluation
│   ├── stability.ts         # Frame-to-frame stability rules (3 stable frames)
│   ├── mode-detection.ts    # cos phi → Normal / Phase-only (2 stable reads)
│   ├── calibration-gates.ts # Every block reason + calibration completion checks
│   └── data-export.ts       # Save Data field filter + receive-time timestamp
├── transport/   # The only layer that touches the network
│   ├── mqtt.service.ts      # mqtt.js client: connect, subscribe, publish, message stream
│   └── auth/
│       ├── cognito-credentials.service.ts  # Cognito login → temporary AWS credentials
│       └── aws-sigv4.ts     # Synchronous SigV4 signer for the WSS upgrade URL
├── state/
│   └── telemetry.service.ts # Per-SN device state, message handling, frame buffering
├── workflow/
│   └── calibration.service.ts # Commands, gating enforcement, timeouts, session logs, exports
├── ui/dashboard/  # The component (template + styles + thin orchestration only)
└── index.ts       # Barrel exports — the app imports the folder, nothing else changes
```

Why this shape:

- **`domain/` is pure functions over data** — Wattnow's safety ranges, stability rules, and calibration gates can be tested with plain inputs, no broker or browser needed. Changing a limit means editing one constant in one file.
- **`transport/` is the only MQTT touchpoint** — if Wattnow later swaps direct browser MQTT for a backend bridge, only this layer changes.
- **`state/` and `workflow/` stay thin** — they orchestrate (signals, timers, command flow) and delegate every rule to `domain/`.
- **`ui/` has no business logic** — it reads signals and calls services; button-enabling reasons come from the gates layer verbatim.

## First-time setup

### 1. Prerequisites

- Node.js + npm (`npm install` pulls Angular and all dependencies).
- A local MQTT broker with a **WebSockets listener** for lab testing (Mosquitto recommended).
- Optional: Node-RED to run the device simulator flows.

### 2. Local broker (Mosquitto)

Minimal `mosquitto.conf` for the lab:

```conf
listener 1883
allow_anonymous true

listener 9001
protocol websockets
allow_anonymous true
```

Start it and verify both ports listen (`netstat -an | findstr ":1883 :9001"`).

> ⚠️ **Only one broker per machine.** If Mosquitto is also installed as a Windows
> service, it binds `127.0.0.1:1883` and silently hijacks `localhost` connections.
> Stop it (`net stop mosquitto` in an admin shell) — see *Known errors & blockers*.

### 3. Device simulator

Import `node-red-wattnow-5sn-simulator.json` into Node-RED and deploy — it publishes
five SNs (`sn-13-10001`, `sn-14-10002`, `sn-17-10003`, `sn-18-10004`, `sn-13-10005`)
and answers calibration commands (including `DiagAde` replies).

### 4. Dashboard

```bash
npm install
npm start
```

Open `http://localhost:4200`.

### 5. AWS IoT profile (optional)

Select the **AWS IoT** profile and enter the Cognito username/password
provided by Wattnow (fields appear automatically for AWS brokers). The pool/client
IDs are already in `core/dashboard-config.ts`. Note: AWS connect is currently blocked
server-side (`InvalidIdentityPoolConfigurationException`) — see *Known errors & blockers*.

## Using the dashboard

1. **Pick the broker** in the dropdown, then **Connect** — the top-right panel shows the connection state.
2. **Add SNs** in the *Add SN* field (e.g. `sn-13-10001`) and press **Add** — a panel appears per SN; telemetry fills in as frames arrive.
3. **Watch the safety badges**: green *Ready* means the device is live, stable, and inside all ranges; amber/red shows the exact blocking reason in the strip below the table.
4. **Capture the baseline**: click **Validate Calibration** — the dashboard sends `diag_mode_ade:1` and waits for the `DiagAde` frame (Diag badge flips to *Ready*). Calibration buttons stay locked until then.
5. **Run calibrations in order**: **U/I Calibration** → **Phase Calibration** → **Power Calibration**. Each runs only when its gates pass (mode, stability, ranges, prior steps); disabled buttons show the reason on hover.
6. **Relay ON / OFF** (10A CTs only): the clicked button turns green while that state is active.
7. **Sending interval**: adjusts how often devices report (1–300 s), applied via `sending_interval` command.
8. **Save Data**: downloads one file per SN (named after the SN) with all buffered frames — before, during, and after calibration.
9. **STOP** aborts in-progress commands; **Release lock** clears a safety lock.
10. The **command log** at the bottom records every action, MQTT error (with AWS error code, HTTP status, and request ID), and device reply.

## MQTT topics

Per active SN the dashboard:

| Direction | Topic | Payload |
|---|---|---|
| Subscribe | `wattnow-v2/data/{sn}` | Telemetry frames (`Frame:"Data"`): rssi, freq, cur/vol/pa/pac/pre/phi per phase, kwh, thd, relay state… |
| Subscribe | `wattnow-v2/log/{sn}` | Diagnostic frames (`Frame:"DiagAde"`): ADE gains used as calibration baseline |
| Publish | `wattnow-v2/cmd/{sn}` | Commands: `{diag_mode_ade:1}`, `{cmd:"CT_600A"}`, `{SET_RELAY:1}`, sending interval, calibration steps… |

## Broker profiles

Defined in `src/app/wattnow-calibration/core/dashboard-config.ts` (overridable via `WATTNOW_CALIBRATION_CONFIG`, see *Integration contract*):

- **Local lab broker** — `ws://localhost:9001/mqtt` (Mosquitto with the WebSockets listener enabled).
- **AWS IoT** — AWS IoT Core over WSS (port 443), authenticated with Cognito User Pool login → Identity Pool credentials → SigV4-signed WebSocket. Requires the Cognito user/password fields.

## Calibration workflow (spec)

Order matters and is enforced by the UI:

1. **Add SNs** — validated against `sn-{13|14|17|18}-{number}` (max 10 digits), up to **5 active SNs**.
2. **Validate Calibration** — sends `{diag_mode_ade: 1}` and waits for the `DiagAde` frame; captures the ADE gains baseline. Calibration buttons stay locked until the baseline arrives.
3. **U/I Calibration** — requires Normal mode (cos phi ≥ 0.8).
4. **Phase Calibration** — available in Phase-only mode (cos phi ≤ 0.6) or Normal.
5. **Power Calibration** — **gated**: requires U/I calibration done first, and Phase before Power where applicable.
6. **Save Data** — exports captured telemetry (see below). Save Log and Report are stubs pending Wattnow's format decision.

Automatic behavior:

- **Mode detection** from average `phiA/B/C`: Normal after 2 stable frames > 0.8, Phase-only after 2 stable frames < 0.6.
- **Stability gate**: calibration needs 3 consecutive stable frames (freq, voltage, current, phi within limits).
- **Sticky telemetry**: values stay visible for a grace period, then the device is marked *stale*.

### Safety ranges

| Measurement | 10A CTs | 1000A CTs |
|---|---|---|
| RSSI | 13–25 dB | 13–25 dB |
| Frequency | 49.5–50.5 Hz | 49.5–50.5 Hz |
| Voltage | 229.8–230.1 V | 229.8–230.1 V |
| Current | 9.9–10.1 A (hard warning outside 9.5–10.5) | 99.5–100.5 A |
| Active/Apparent power | 2297–2303 W | 22000–24000 W |
| Power factor | 0.98–1.0 (Normal) / 0.48–0.51 (Phase-only) | same |

CT groups: **10A CTs** (`CT_600A`, `CT_200A`, `CT_5A`) and **1000A CTs** (`CT_1000A`, `CT_2000A`, `CT_4000A`, `CT_RCG`). Relay controls are hidden for 1000A CTs.

## Save Data

Buffers every raw `data` frame per SN (last **2000 frames**, from the moment the SN is added — before/during/after calibration). Clicking **Save Data** downloads one file per SN named exactly after the SN (e.g. `sn-13-10001`, no extension), one JSON frame per line, containing only the Wattnow reference field set (`serial`, `device`, `FW_ver`, …, `freq`, `timestamp`) with a receive-time `timestamp` appended.

## Limits

- Max **5 active SNs**; SN families limited to 13, 14, 17, 18.
- Frame buffer capped at 2000 frames per SN (oldest dropped first).
- Sending interval bounded to **1–300 seconds**.
- Command timeout: **30 s** per calibration command.
- CT group / CT ratio cannot change while a command is in progress.
- Save Log and Report are **not implemented yet** (waiting for Wattnow's format/API decision).
- Browser cannot use X.509 device certificates for MQTT — production access from the browser is SigV4/Cognito only.

## Conditions

- A broker must be reachable before connecting: local Mosquitto with a WebSockets listener on 9001, or valid Cognito credentials for AWS.
- Calibration requires: live (non-stale) telemetry, captured DiagAde baseline, stable measurements, and values inside the safety ranges.
- The dashboard only shows data for SNs you added — it ignores all other traffic on the broker.

## Known errors & blockers

| Symptom | Cause | Fix / status |
|---|---|---|
| `InvalidIdentityPoolConfigurationException` (HTTP 400) on AWS connect | The Cognito identity pool has no usable authenticated IAM role for this account | **Blocked on Wattnow's AWS admin** — they must attach the authenticated role (or add the user to the mapped group). Login itself works; credential issuance fails. |
| `NotAuthorizedException: Unauthenticated access is not supported` | Anonymous access disabled on the identity pool | Expected — use the Cognito login fields. |
| Connected but no telemetry | Added SNs don't match what the device/simulator publishes | Add the exact SNs being published (check with any MQTT client on `wattnow-v2/#`). |
| Connected but no telemetry (Node-RED simulator) | **Two Mosquitto instances** on the machine: the Windows-service broker binds `127.0.0.1:1883` and hijacks `localhost`, so Node-RED publishes to the wrong broker | Stop the service (`net stop mosquitto`, admin) or point Node-RED at the machine's LAN IP. |
| Dashboard suddenly disconnected | Broker restarted → WebSocket dropped | Reload the page and Connect again. |
| `command timed out` in the log | No device reply within 30 s (device offline, wrong SN, simulator not answering) | Check the device/simulator and the SN. |
| Calibration buttons disabled | Safety gate: missing baseline, unstable or out-of-range measurements, another command running, stale data | The warning strip under each panel states the exact reason; the block banner explains power-calibration gating. |
| Browser asks permission for multiple downloads | Save Data with several SNs downloads one file per SN | Allow multiple downloads for localhost. |

## Test assets (repo root)

- `node-red-wattnow-5sn-simulator.json` / `node-red-wattnow-sn-simulator.json` / `node-red-test-flow.json` — Node-RED flows simulating the analyzers (data + DiagAde replies to commands).
- `cognito-*.js`, `aws-*.js`, `ws(s)-443-probe.js` — AWS/Cognito diagnostic probes (re-run them after Wattnow fixes the identity pool).

## Integration into another Angular app

The dashboard is a standalone component in `src/app/wattnow-calibration/`. Copy the folder and import:

```ts
import { WattnowCalibrationDashboardComponent } from './wattnow-calibration';

@Component({
  imports: [WattnowCalibrationDashboardComponent],
  template: '<app-wattnow-calibration-dashboard />',
})
export class SomePageComponent {}
```

Keep `transport/mqtt.service.ts` as the only place that talks to MQTT — if Wattnow later chooses a backend/WebSocket bridge instead of direct browser MQTT, swap the implementation inside that layer and leave the rest of the dashboard untouched.

### Integration contract (config & login)

The dashboard is **environment-agnostic**: nothing environment-specific is hardcoded anymore. Broker profiles, Cognito pool IDs, and the topic root come from one injection token, so embedding the dashboard never conflicts with the host app's own `environment.ts` files — the host just adds the values to its existing env files.

**1. Config** — provide `WATTNOW_CALIBRATION_CONFIG` at bootstrap (omit anything that should keep the built-in default):

```ts
import { WATTNOW_CALIBRATION_CONFIG, WattnowCalibrationConfig } from './wattnow-calibration';
import { environment } from '../environments/environment';

// environment.ts (the host app's own env file):
// dashboard: {
//   mqttTopicRoot: 'wattnow-v2',
//   defaultBrokerId: 'aws',
//   mqttBrokers: {
//     aws: {
//       id: 'aws', name: 'AWS IoT',
//       host: '<their>.iot.eu-west-1.amazonaws.com', port: 443, protocol: 'wss', path: '/mqtt',
//       tls: { enabled: true },
//       awsIot: { cognito: {
//         identityPoolId: '<their identity pool>',
//         userPoolId: '<their user pool>',
//         userPoolClientId: '<their app client>',
//       } },
//     },
//   },
// } satisfies Partial<WattnowCalibrationConfig>,

providers: [{ provide: WATTNOW_CALIBRATION_CONFIG, useValue: environment.dashboard }];
```

If nothing is provided, the dashboard falls back to its built-in defaults (local Mosquitto + the calibration-bench AWS profile).

**2. Login** — if the host app already logs users in with its Cognito user pool, provide a `CalibrationLoginProvider` that returns the current user; the dashboard's username/password fields are then bypassed:

```ts
import { CalibrationLoginProvider } from './wattnow-calibration';

class HostAppLoginProvider extends CalibrationLoginProvider {
  getLogin() {
    const session = this.auth.currentUser(); // host app's auth service
    return session
      ? { userPoolId: '...', userPoolClientId: '...', username: session.username, password: session.password }
      : undefined; // undefined → dashboard shows its own login fields
  }
}

providers: [{ provide: CalibrationLoginProvider, useClass: HostAppLoginProvider }];
```

Without a provider, the standalone default (`DashboardFieldsLoginProvider`) keeps the built-in login fields — exactly what this repo's `app.config.ts` does.

> Note: the host's Identity Pool must trust its User Pool and its authenticated IAM
> role needs `iot:Connect` / `iot:Subscribe` / `iot:Receive` — same requirement as the
> standalone AWS profile (see *Known errors & blockers*).

## Security notes

- Never commit certificates or private keys (`aws-certs/`, `*.pfx`, `*.pem`, `*.key` are gitignored).
- Cognito pool/client IDs in config and probes are identifiers, not secrets — but avoid them in public repos if possible.
