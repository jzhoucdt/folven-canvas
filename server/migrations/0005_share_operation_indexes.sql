-- PostgreSQL. Run outside a transaction before deploying to a busy existing table.
-- Drop any invalid index left by an interrupted concurrent build before retrying.
CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_shared_namespace_op_id
    ON operations (namespace_id, op_id) WHERE ops_namespace = 'shared';

CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_shared_blob_document
    ON operations (namespace_id, ((payload::jsonb)->>'documentId'))
    WHERE ops_namespace = 'shared' AND ((payload::jsonb)->>'collection') IN ('images', 'clips');
