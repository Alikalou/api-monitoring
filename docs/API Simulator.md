# API Simulator

The simulator runs independently in one Node.js process. Its HTTP control API and HTTPS endpoints bind to `127.0.0.1`. Configuration is kept in memory and resets to healthy when the process restarts.

## Start and stop

Install dependencies, generate local certificates, and start the simulator.

```powershell
npm install
npm run simulator:certs
npm run simulator
```

Stop the simulator with Ctrl+C.

| Service | Default address |
| --- | --- |
| Control API | `http://127.0.0.1:8080/control/endpoints` |
| Endpoint 1 | `https://127.0.0.1:8443/` |
| Endpoint 2 | `https://127.0.0.1:8444/` |
| Endpoint 3 | `https://127.0.0.1:8445/` |

## Local TLS certificates

Certificate generation requires OpenSSL. The generation script uses OpenSSL from the PATH, with a Git for Windows fallback, or an executable specified by the `OPENSSL` environment variable. Certificates are written to `certs/simulator/` by default, which is excluded from Git. Running the command again preserves an existing complete certificate set.

The generated trusted server certificate is signed by the local `ca.cert.pem` and covers `localhost` and `127.0.0.1`. The TLS failure behavior uses an unrelated self-signed certificate. To trust the healthy simulator when using Node.js, set the CA path before launching the HTTP client or monitoring engine in the same shell.

```powershell
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path 'certs/simulator/ca.cert.pem').Path
```

Certificate verification remains enabled. The following command uses the generated CA for a direct request.

```powershell
curl.exe --cacert certs/simulator/ca.cert.pem https://127.0.0.1:8443/
```

For a different certificate location, set `SIMULATOR_CERT_DIR` before generating certificates and starting the simulator. Generate a new set in a fresh directory when certificates expire and update the trusted CA path accordingly.

## Control API

```powershell
$control = 'http://127.0.0.1:8080/control/endpoints'
Invoke-RestMethod $control
Invoke-RestMethod "$control/1"
Invoke-RestMethod -Method Patch -Uri "$control/1" -ContentType 'application/json' -Body '{"behavior":"http_failure","statusCode":503}'
```

A successful PATCH returns the applied configuration. Each endpoint retains its original URL. Changing behavior resets the endpoint's configuration to the new behavior's defaults, and further PATCH requests can change individual supported fields. TCP and TLS fault transitions stop or recreate the affected listener and close its existing connections. HTTP-level changes update the in-memory configuration while preserving connections and the configuration of requests already in progress. Other endpoints and the control API continue running.

## Reproduce failure categories

Use the following JSON bodies with `PATCH /control/endpoints/1`, then request the same endpoint URL through the monitoring engine or an HTTPS client with certificate verification enabled.

| Failure | PATCH body | Expected network behavior |
| --- | --- | --- |
| Healthy | `{"behavior":"healthy"}` | HTTP 200 and valid JSON |
| AF-02 | `{"behavior":"connection_failure"}` | TCP listener stops. A new connection is refused. |
| AF-03 | `{"behavior":"tls_failure"}` | TLS verification fails against the configured trusted CA. |
| AF-04 | `{"behavior":"timeout","delayMs":5000}` | Response arrives after the client deadline. |
| AF-05 | `{"behavior":"http_failure","statusCode":503}` | Unexpected HTTP response status. |
| AF-06 | `{"behavior":"slow_response","delayMs":500}` | Delayed HTTP 200 response. |
| AF-07 | `{"behavior":"invalid_format","body":"not JSON"}` | HTTP 200 with `application/json` and a body that cannot be parsed as JSON. |

For AF-04 and AF-06, configure a monitoring request deadline of 1000 ms and a latency threshold of 200 ms as an example. The timeout behavior delays the response by 5000 ms, and the slow behavior delays it by 500 ms. The failure category depends on the monitoring client's configured deadline and threshold.

Delay values must be positive integer milliseconds within Node.js's timer range. The HTTP failure status can be an integer from 201 through 599. `body` may be any JSON value for healthy, delayed and HTTP-failure responses. Invalid-format bodies must be strings that cannot be parsed as JSON.

Use this command to restore healthy behavior at any time.

```powershell
Invoke-RestMethod -Method Patch -Uri "$control/1" -ContentType 'application/json' -Body '{"behavior":"healthy"}'
```

### AF-01 DNS failure

Use the static URL `https://api-monitoring-test.invalid/`. Its reserved `.invalid` hostname is intentionally nonexistent. Verify independently with a real DNS lookup.

```powershell
node -e "require('node:dns').lookup('api-monitoring-test.invalid',(error,address)=>{console.log(error?.code ?? address)})"
```

The expected DNS result is `ENOTFOUND`. This scenario requires no simulator listener or control configuration; use a healthy simulator URL again to restore the monitored target.

## Additional endpoints

Set environment variables before starting the simulator. Endpoint ports are consecutive beginning at `SIMULATOR_BASE_PORT`.

```powershell
$env:SIMULATOR_ENDPOINT_COUNT = '3'
$env:SIMULATOR_BASE_PORT = '8443'
$env:SIMULATOR_CONTROL_PORT = '8080'
npm run simulator
```

Choose ports available on the local machine.

## Integration tests

```powershell
npm run test:simulator
```

The tests generate temporary certificates, provision real HTTPS and control listeners on available ports, and clean up afterward. They verify genuine TCP and TLS errors, client deadlines, response delays, unexpected responses, independent listeners, concurrent requests, and recovery on the original URLs. The DNS scenario can be checked separately using the command above.
