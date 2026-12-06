# homelab-bucketlist

Shared household tracker for life goals, experiences, and travel destinations.

## Features

- Separate local accounts identify household members; all authenticated
  members can view and manage the shared list.
- Assign goals to a member or to Shared. Filter the list by owner, status, and
  category.
- Record a description, tags, category, target date, and completion date.
- Track To Do, In Progress, and Completed status.
- Add and check off multi-step sub-checklists.
- Attach up to 10 JPEG, PNG, or WebP photo memories per goal (4 MB each).
  Photos are stored separately from SQLite in the uploads directory and served
  only to signed-in members.
- SQLite persistence, health check, aggregate Prometheus metrics, structured
  JSON error logs, non-root container, and API tests.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

Create a separate local account for each household member. Passwords must be
12-256 characters; account creation and password resets are local CLI
operations, not public signup routes.

```sh
BUCKETLIST_USER_PASSWORD='use-a-unique-secret-of-your-own' npm run user -- add alex
BUCKETLIST_USER_PASSWORD='use-a-different-secret-of-your-own' npm run user -- add spouse
npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/bucketlist.sqlite`; photos default to `./data/uploads`. Set `PORT`,
`HOST`, `DB_PATH`, or `UPLOAD_DIR` to override the listener, database file, or
photo directory. In production, the container sets `COOKIE_SECURE=true`, so
the session cookie is only sent over HTTPS.

Reset a password and revoke that user's active sessions with:

```sh
BUCKETLIST_USER_PASSWORD='new-unique-secret-of-your-own' npm run user -- password alex
```

For a container deployment, run the account command inside the app container
so it uses the database mounted at `/data`:

```sh
BUCKETLIST_USER_PASSWORD='use-a-unique-secret-of-your-own' \
  docker exec -e BUCKETLIST_USER_PASSWORD "$CONTAINER" node scripts/manage-user.js add alex
```

Run the API tests with `npm test`.

## API and operations

- `GET /healthz` checks service/database health. `GET /metrics` exposes
  aggregate goal/status/photo counts and database availability, size, WAL
  size, and query duration. Metrics have no user or goal labels.
- `POST /api/login`, `POST /api/logout`, and `GET /api/me` manage local
  sessions. All goal, member, and photo APIs require authentication.
- `GET /api/members` lists household accounts for owner assignment.
- `GET/POST /api/goals`, `GET/PUT/DELETE /api/goals/:id` list and manage goals.
  The list supports `status`, `category`, and `owner` filters.
- `POST /api/goals/:id/photos`, `GET/DELETE /api/photos/:id` manage private
  JPEG, PNG, and WebP photo files. Uploads are limited to 4 MB each and 10
  photos per goal.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the SQLite database and photo files under `/data`. Mount persistent storage at
`/data`; back up both the database and `/data/uploads` together. Restrict
access at the trusted network/Ingress layer and enforce the homelab's mTLS
policy. Login failures are rate-limited per source IP in memory. Structured
error logs omit goal content and user identifiers. SQLite and photo contents
are not encrypted by the app; protect them with host encryption and encrypted
backups.

The GitHub Actions workflow runs syntax checks and the test suite, then builds
the Docker image. Publishing that image to the private registry and verifying
its in-toto provenance are part of the remaining deployment work.

## Remaining

- Deploy through GitOps behind mTLS and verify secure-cookie behavior through
  the ingress.
- Publish the tested image to the private registry and add/verify its
  provenance attestation.
- Configure persistent `/data`, encrypted backups for both SQLite and photos,
  and complete a restore drill.
- Validate the interface and accessibility in supported desktop and mobile
  browsers before using real household data.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set,
which the `homelab-app` chart does (`tracing.enabled`, on by default). It then traces every
incoming request except `/healthz` and `/metrics` as a child of Traefik's span, and every outgoing
`fetch()`, and sends the spans to VictoriaTraces (OTLP/protobuf). Without the variable, for
example with `npm start` on a laptop, it does nothing. The OpenTelemetry packages are the only
runtime dependencies (`package-lock.json`); CI scans them and the image with Trivy. Details:
homelab-docs `docs/observability.md#traces`.
