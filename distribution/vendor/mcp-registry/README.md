# Vendored: MCP Registry server.json schema

- File: `server.schema.json`, the official `server.json` schema, version 2025-12-11.
- Source: <https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json>
  (also `internal/validators/schemas/2025-12-11.json` in
  [modelcontextprotocol/registry](https://github.com/modelcontextprotocol/registry) at
  commit `8181be253c85710fed0e61fecb65cc0378acad25`).
- License: Apache License 2.0, copyright the MCP Registry contributors. The full text is in
  `LICENSE`. The file is unmodified.

`scripts/distribution.ts` validates the generated registry entry against this schema offline.
To move to a newer schema version, replace the file, update `REGISTRY_SCHEMA_URL` in the script,
and run `npm run distribution`.
