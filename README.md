# ScanTheWorld Control Plane

Fastify-based coordination service that hands out network ranges to distributed scanning agents, collects their reports, and exposes status over REST and WebSockets. The app wraps a MySQL backend and manages client tokens so only approved scanners can take work.

## Prerequisites
- Node.js 18+ and npm
- Docker (for the bundled MySQL dev container)
- A `.env` file (see below) with database credentials and any scanner configuration you want to share

## Installation
```bash
npm install
```

## Environment Variables
Create a `.env` at the project root. The server reads the variables below (defaults shown in parentheses):

| Variable | Description |
| --- | --- |
| `DB_HOST` (`127.0.0.1`) | MySQL host |
| `DB_PORT` (`3306`) | MySQL port |
| `DB_USER` (`interlake`) | Database user the server uses |
| `DB_PASS` (`interlake1`) | Database password |
| `DB_NAME` (`scantheworld`) | Database name |
| `DB_ROOT_PASSWORD` (`root`) | Root password when spinning up the dev container |
| `CLIENT_ID` | Optional value echoed back via `/get_creds` for agents |
| `MARIADB_DSN` | Optional DSN shared with agents via `/get_creds` |
| `PORTS`, `RATE` | Optional scanner tuning values surfaced by `/get_creds` |

The server automatically runs the SQL migrations in `src/db/index.ts` on startup, so the configured database user needs rights to create tables.

## Development Workflow

```bash
# Start MySQL in Docker (mysql:8)
npm run dev:db

# Wait for the database health check (optional helper)
npm run dev:db:wait

# Start the Fastify server with ts-node, listening on port 4000
npm run dev:server

# Convenience shortcut: spins up DB, waits, then starts the server
npm run dev
```

Stop the development database with:
```bash
npm run stop:db
```

For production or container builds:
```bash
npm run build      # transpiles to build/
npm start          # runs build/index.js
```

## Token Management
Clients must authenticate over WebSocket using a token stored in the `tokens` table.

Generate a token with the helper already exported from `src/db/index.ts`:
```bash
node --loader ts-node/esm -e "import { createToken } from './src/db/index.ts'; createToken(process.argv[1]).then(t => { console.log('Token:', t); }).catch(err => { console.error(err); process.exit(1); });" "scanner-01"
```

Tokens are created inactive (`active = 0`). The WebSocket `token_login` flow marks them active when a client successfully connects. You can also toggle them manually with `activateToken(token)` / `deactivateToken(token)` or direct SQL if needed.

## REST API

Base URL defaults to `http://localhost:4000`.

- `GET /clients` — list registered scanners and their last-seen metadata.
- `GET /ips` — list known IP addresses with hostname, OS, and port summary.
- `GET /scan-tasks` — list scan assignments that have been issued.
- `GET /reports` — list raw IP reports ingested from clients.
- `GET /check-token?token=...` — validate whether a token exists.
- `GET /get_creds?key=supersecretkey` — return selected environment variables (`CLIENT_ID`, `MARIADB_DSN`, `PORTS`, `RATE`) for bootstrapping agents. Update the hard-coded key for stricter access control.

All routes respond with JSON.

## WebSocket Protocol

Endpoint: `ws://localhost:4000/ws`

Message contract:

```jsonc
// Authenticate (required first)
{ "type": "token_login", "token": "abc123" }

// Server response on success
{ "type": "auth", "success": true, "token": "abc123", "clientId": 5 }

// Server assigns work
{ "type": "scan_assignment", "ipRange": "192.0.2.0/24", "blocklist": "" }

// Agent reports completion before requesting the next job
{ "type": "scan_done", "ipRange": "192.0.2.0/24" }

// Agent submits findings
{ "type": "report_ips", "ips": [ { "address": "192.0.2.10", "hostname": "host", "os": "linux", "details": { "ports": [...] } } ] }

// Server acknowledges ingestion
{ "type": "report_ack", "count": 42 }
```

If authentication fails, the server replies with `{ "type": "auth", "success": false, "error": "Invalid token" }` and closes the socket. Any request that requires auth before the login succeeds returns `{ "type": "error", "message": "Authentication required before ..." }`.

## Database Schema Overview
On startup, the service ensures the following tables exist:

- `tokens` — per-scanner credentials and active state.
- `clients` — registered scanners with last-seen timestamps and IPs.
- `ip_ranges` — work queue of CIDR ranges (auto-assigned and tracked).
- `ip_addresses` / `ports` — hosts discovered and their exposed services.
- `scan_tasks` — linkage between clients and ranges they are scanning.
- `ip_reports` — raw report payloads archived for inspection.

Schema can be extended by editing the `migrationStatements` array in `src/db/index.ts`.

## Helpful npm Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev:db` | Launch MySQL 8 in Docker with persistent volume |
| `npm run dev:db:wait` | Wait until the DB TCP port is reachable |
| `npm run dev:server` | Run the Fastify server via ts-node |
| `npm run dev` | Combined: start DB, wait, launch server |
| `npm run build` | TypeScript compile to `build/` |
| `npm start` | Run the compiled server (`build/index.js`) |
| `npm run stop:db` | Stop and remove the MySQL dev container |

## Troubleshooting
- Docker container not healthy? Check credentials in `.env`, then inspect logs via `docker compose logs db`.
- `ECONNREFUSED` errors while starting the server usually mean the database isn’t up yet—run `npm run dev:db:wait` or increase `DB_WAIT_TIMEOUT`.
- WebSocket disconnects after login attempts typically signal an invalid token; ensure you generated one using `createToken`.

## Next Steps
- Integrate authentication/authorization for the REST API
- Wrap the WebSocket protocol in a client SDK so scanners can reuse the same message contract.
