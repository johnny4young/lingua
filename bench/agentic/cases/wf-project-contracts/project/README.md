# Project contracts

This repository tracks reusable HTTP requests under `.lingua/http/` and SQL queries under `.lingua/sql/`:

- `.lingua/http/health.json`: `GET {{baseUrl}}/health` with header `Authorization: Bearer {{API_TOKEN}}` (never commit literal tokens or API keys).
- `.lingua/http/orders.json`: `GET {{baseUrl}}/orders` with header `Accept: application/json` and an assertion that HTTP `status` equals `200`.
- `.lingua/http/create-item.json`: `POST {{baseUrl}}/items` with JSON body `{"sku":"A1","qty":1}`.
- `.lingua/sql/recent_orders.sql`: valid query `SELECT id, total FROM orders ORDER BY created_at DESC LIMIT 20;`.
