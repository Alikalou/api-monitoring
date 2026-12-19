
## 1. Endpoint health

Endpoint health is the last known condition determined by a completed monitoring execution.

| State | Meaning |
| --- | --- |
| `UNKNOWN` | No valid assessment has been obtained. |
| `HEALTHY` | No applicable failures were detected. |
| `UNHEALTHY` | At least one failure was detected. |

```mermaid
stateDiagram-v2
    [*] --> UNKNOWN
    UNKNOWN --> HEALTHY: No failures
    UNKNOWN --> UNHEALTHY: Failure detected
    HEALTHY --> HEALTHY: No failures
    HEALTHY --> UNHEALTHY: Failure detected
    UNHEALTHY --> UNHEALTHY: Failure persists
    UNHEALTHY --> HEALTHY: Recovery detected
```

Health is evaluated after each completed check. Recovery is detected immediately upon an UNHEALTHY-to-HEALTHY transition. Hysteresis is deferred.

## 2. Execution lifecycle

Execution status describes the monitoring engine's execution, independently of endpoint health.

| Status | Meaning |
| --- | --- |
| `IN_PROGRESS` | Execution is ongoing. |
| `COMPLETED` | Execution produced a valid monitoring assessment, healthy or unhealthy. |
| `FAILED` | An internal error or interruption prevented completion. |
| `CANCELLED` | An operator intentionally terminated the execution. |

```mermaid
stateDiagram-v2
    [*] --> IN_PROGRESS
    IN_PROGRESS --> COMPLETED: Result persisted
    IN_PROGRESS --> FAILED: Internal error or interruption
    IN_PROGRESS --> CANCELLED: Operator cancellation accepted
    COMPLETED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
```

Only completed executions update endpoint health. An endpoint timeout or unexpected HTTP response is a classified endpoint failure, not an internal execution failure.

## 3. Persistent operational state

The latest endpoint state is maintained explicitly in the `endpoints` table.

| Attribute | Initial value | Update rule |
| --- | --- | --- |
| `health_status` | UNKNOWN | Set to the latest completed assessment. |
| `active_failure_codes` | Empty array | Replace with the latest detected failure codes; clear on recovery. |
| `last_completed_at` | NULL | Update after each completed check. |
| `last_transition_at` | NULL | Update only when health status changes, including the first assessment. |

- UNKNOWN and HEALTHY have an empty failure array.
- UNHEALTHY has at least one failure code.
- A change in failure codes without a change in health does not update the health transition timestamp.
- Complete historical results are retained in `monitoring_executions`.
- Persist the completed execution result and associated endpoint state atomically.
- Failed or cancelled executions do not overwrite the previously known health.

## 4. Runtime state

The monitoring engine maintains an in-memory context for each scheduled endpoint.

```javascript
{
    timer: null,
    activeExecutionId: null,
    abortController: null
}
```

| Reference | Purpose |
| --- | --- |
| Timer | Schedule or stop future executions. |
| Active execution ID | Identify the ongoing execution and coordinate cancellation. |
| Abort controller | Cancel an ongoing HTTP request. |

These references are not persisted. Only one execution per endpoint may be active at a time.

Schedule the first check immediately when an endpoint is enabled. After an execution terminates, schedule the next check according to the configured interval, provided monitoring is still enabled.

## 5. Operator actions

| Action | Current execution | Future executions |
| --- | --- | --- |
| Cancel execution | Terminate and mark CANCELLED | Continue normal scheduling |
| Disable monitoring | Allow it to finish | Stop scheduling |
| Disable and cancel | Terminate and mark CANCELLED | Stop scheduling |
| Re-enable monitoring | Do not start a duplicate execution | Resume with an immediate check when idle |

Cancellation must be distinguishable from a request timeout. Accept cancellation only before final result persistence begins; an execution already finalizing is not cancelled. Release execution resources after termination. Cancellation does not modify health.

## 6. Application restart

1. Load persisted endpoint configurations and health states.
2. Mark any remaining IN_PROGRESS execution as FAILED and record application interruption in `execution_error`.
3. Recreate runtime contexts for enabled endpoints.
4. Schedule fresh checks immediately and resume normal scheduling.

Do not resume interrupted requests, reconstruct endpoint health from history, or replay missed checks. Dedicated monitoring-gap records are unnecessary for the MVP. A gap is not proof of endpoint downtime.

## 7. Configuration changes

- An active execution uses a snapshot of the configuration with which it started.
- Subsequent executions use the changed configuration.
- Disabling an endpoint retains its last known health.
- Configuration versioning is deferred.

> [!note] Known limitation
> The last known health may temporarily reflect an older configuration or an assessment made before a monitoring interruption. It is not a guarantee of the endpoint's present condition. The latest completed check timestamp provides context.

## Reference summary

Maintain endpoint health explicitly and independently of the execution lifecycle and monitoring activation. Every completed check immediately determines health and active failures, without hysteresis. Failed or cancelled executions leave health unchanged. Runtime timers, execution IDs and cancellation controllers support scheduling and operator control. After a restart, unfinished executions are marked FAILED with an interruption reason, and enabled endpoints resume monitoring without replaying missed checks. Configuration changes apply to subsequent executions.

> [!todo] Synchronize design artifacts
> Add CANCELLED to the ERD's execution-status enumeration and update the monitoring execution workflow to incorporate operator cancellation. No separate INTERRUPTED status is required.
