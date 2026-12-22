# API Simulator

A standalone Node.js process with three independent HTTPS listeners by default
and a separate Express HTTP control server. It uses no database. Each target
supports six reversible failure scenarios and healthy behavior; DNS failure
is a separate static target.

## Start and stop

Requirements: Node.js LTS (the project requires Node's native test runner and
env-file support), npm and OpenSSL 1.1.1+ on PATH. On Windows, OpenSSL can also
be installed through Git for Windows or WSL.

From the repository root:

```sh
npm ci
npm run simulator:certs
npm run simulator
```

Generate certificates once before first use. The command creates a local CA,
a valid server certificate signed by it, and an unrelated self-signed
certificate in `simulator/.certificates/` (ignored by Git). Re-running
generation replaces them; restart the simulator and any clients using the
old CA afterward. Never commit private keys or add this CA to your global
trust store.

Default URLs:

| Target | URL |
|---|---|
| 1 | https://127.0.0.1:3101/api/1 |
| 2 | https://127.0.0.1:3102/api/2 |
| 3 | https://127.0.0.1:3103/api/3 |
| DNS failure | https://simulator.invalid/api/1 |
| Control | http://127.0.0.1:3100/control/endpoints |

All targets start healthy; configuration is reset on restart. Ctrl+C
stops the simulator and closes its listeners and connections.

The listeners and unauthenticated control API bind only to loopback:
run the monitor on the same host (not in a separate Docker container).
Do not expose the control API publicly.

## Certificate trust

Use the generated CA for the monitoring client; keep certificate validation
enabled. For a Node process, set the following before launching it:

PowerShell:

```powershell
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path simulator/.certificates/ca.pem).Path
# Start the monitoring engine from this shell when it is implemented.
```

Bash:

```sh
export NODE_EXTRA_CA_CERTS="$PWD/simulator/.certificates/ca.pem"
```

For a client configured with an explicit HTTPS agent, use the local CA as
appropriate; an explicit `ca` can replace the default trust set. Do not use
`NODE_TLS_REJECT_UNAUTHORIZED=0` or curl's `-k` flag.

## Control API

| Method | Path | Function |
|---|---|---|
| GET | /control/endpoints | List targets and configurations |
| GET | /control/endpoints/:id | Inspect one target |
| PATCH | /control/endpoints/:id | Apply a behavior change |

Use JSON patches. An unknown target returns 404; invalid configurations
return 400 and leave the previous behavior unchanged. A successful PATCH
returns the applied configuration after any listener transition completes.
Updates to the same target are serialized.

Example (Bash; use curl.exe or Invoke-RestMethod in PowerShell):

```sh
curl http://127.0.0.1:3100/control/endpoints

curl -X PATCH http://127.0.0.1:3100/control/endpoints/1 \
  -H 'Content-Type: application/json' \
  -d '{"behavior":"http_failure","statusCode":503}'

curl --cacert simulator/.certificates/ca.pem -i https://127.0.0.1:3101/api/1
```

PowerShell equivalent for the PATCH:

```powershell
Invoke-RestMethod -Method Patch -Uri http://127.0.0.1:3100/control/endpoints/1 `
  -ContentType application/json -Body '{"behavior":"http_failure","statusCode":503}'
```

## Failure scenarios

Set each PATCH body below on the same target and make a genuine HTTPS request
to its existing URL using the local CA. For the examples, use a monitor
request deadline of 2,000 ms, a latency threshold of 300 ms and expected
HTTP status 200 with JSON format validation.

| Scenario | PATCH body | Observable result |
|---|---|---|
| Healthy | `{"behavior":"healthy"}` | 200 and valid JSON |
| AF-02 | `{"behavior":"connection_failure"}` | TCP connection refused |
| AF-03 | `{"behavior":"tls_failure"}` | TLS certificate validation fails |
| AF-04 | `{"behavior":"timeout","delayMs":5000}` | Client deadline expires before response |
| AF-05 | `{"behavior":"http_failure","statusCode":500}` | Unexpected status |
| AF-06 | `{"behavior":"slow","delayMs":800}` | Response exceeds latency threshold but arrives before deadline |
| AF-07 | `{"behavior":"invalid_format"}` | 200 with malformed JSON |

For AF-01, independently verify DNS resolution with:

```sh
node -e "require('node:dns').lookup('simulator.invalid',(e,a)=>{console.log(e?.code??a);if(e?.code!=='ENOTFOUND')process.exitCode=1})"
```

Then use the static DNS URL as a monitoring target. DNS resolution must
genuinely fail in the local resolver; avoid a proxy resolving the target
on the client's behalf.

To recover any dynamic target: PATCH `{"behavior":"healthy"}` and make
another check to its original URL. TCP/TLS transitions close existing
connections and recreate the HTTPS listener, so they also invalidate TLS
session state. The controller remains available when a listener is down.
HTTP behavior changes affect new requests; in-flight requests retain a
snapshot of their configuration.

Delay values range from 1 to 60,000 ms; failure statuses from 400 to 599.
The `body` field is a JSON string containing the raw response, configurable
for HTTP behaviors. It must contain valid JSON except in invalid_format
mode (where malformed JSON is required). Changing behavior resets fields
to that behavior's defaults; patching the current behavior retains other
fields. Timeout versus slow is determined by the monitor's own threshold
and deadline; the simulator never receives or reports that classification.

## Capacity testing

Set these environment variables before launching the simulator:

| Variable | Default |
|---|---|
| SIM_COUNT | 3 |
| SIM_BASE_PORT | 3101 |
| SIM_CONTROL_PORT | 3100 |
| SIM_CERT_DIR | simulator/.certificates |

Targets are numbered from 1 and use consecutive ports beginning at
SIM_BASE_PORT. Select unused ports and keep the control port outside the
endpoint range. A custom certificate directory should be outside the
repository or explicitly ignored. Port 0 can be used for ephemeral listeners
in tests; inspect their URLs using the control API.

## Verification

```sh
npm run test:simulator
```

The native Node test runner generates temporary certificates, selects
ephemeral ports, sends genuine HTTPS requests, and cleans up resources.
No PostgreSQL server is needed. It verifies healthy behavior, all six
dynamic scenarios and recovery, concurrent operation, isolation, control
availability, input validation, and configurable target count.
The static DNS target is documented separately; this suite is independent
of the existing database integration suite (`npm test`).

Limitations: one active behavior per target, IPv4 loopback only, no dynamic
DNS, no state persistence, and no production authentication. The simulator
does not yet test the monitoring engine's own failure classification; the
engine will use these targets for that purpose.
