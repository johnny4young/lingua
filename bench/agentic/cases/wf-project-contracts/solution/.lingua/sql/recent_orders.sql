-- lingua-sql-v1
-- name: Recent Orders
SELECT id, total FROM orders ORDER BY created_at DESC LIMIT 20;
