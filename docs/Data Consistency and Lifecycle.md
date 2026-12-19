
## **Transaction Management**

- Persist completed monitoring results and corresponding endpoint operational state within a single database transaction.
    
- Roll back both updates if persistence fails.
    
- Create `IN_PROGRESS` execution records independently.
    
- Do not maintain open database transactions during HTTP requests.
    

## **Data Integrity**

Enforce the following through database constraints and application validation:

- Referential integrity between endpoints and monitoring executions.
    
- Valid monitoring configuration values and predefined failure codes.
    
- Consistency between endpoint health and active failure codes.
    
- Consistency between execution status, timestamps and resulting health.
    
- At most one `IN_PROGRESS` execution per endpoint.
    

## **Data Lifecycle**

- Endpoints can only be deleted when monitoring is disabled and no execution is active.
    
- Endpoint deletion requires operator confirmation and cascades to associated execution records.
    
- Disabling an endpoint preserves its historical data.
    
- Historical records are retained indefinitely for the MVP, unless explicitly deleted with their endpoint.
    
- Historical retrieval supports pagination and time-range filtering.
    
- Automated retention, archival and aggregation mechanisms are deferred.
    

## **Database Indexing**

|Index|Purpose|
|---|---|
|`endpoints(id)`|Primary key lookup|
|`monitoring_executions(id)`|Primary key lookup|
|`(endpoint_id, started_at)`|Historical result retrieval|
|Partial unique index on `endpoint_id` where status is `IN_PROGRESS`|Prevention of overlapping execution records|