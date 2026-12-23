-- Extend permitted endpoint failure codes.

ALTER TABLE endpoints
    DROP CONSTRAINT endpoints_failure_codes_check,
    ADD CONSTRAINT endpoints_failure_codes_check
        CHECK (
            COALESCE(array_ndims(active_failure_codes), 1) = 1
            AND active_failure_codes <@ ARRAY[
                'AF-01', 'AF-02', 'AF-03', 'AF-04',
                'AF-05', 'AF-06', 'AF-07', 'AF-08'
            ]::VARCHAR[]
        );

-- Extend permitted monitoring execution failure codes.

ALTER TABLE monitoring_executions
    DROP CONSTRAINT monitoring_executions_failure_codes_check,
    ADD CONSTRAINT monitoring_executions_failure_codes_check
        CHECK (
            COALESCE(array_ndims(failure_codes), 1) = 1
            AND failure_codes <@ ARRAY[
                'AF-01', 'AF-02', 'AF-03', 'AF-04',
                'AF-05', 'AF-06', 'AF-07', 'AF-08'
            ]::VARCHAR[]
        );