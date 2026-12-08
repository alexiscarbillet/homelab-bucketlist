# homelab-bucketlist

Shared household tracker for life goals, experiences, and travel destinations.

## Features

- Household members sign in with their household client certificate (no
  passwords). Everyone, admin or member, can view and manage the whole list:
  the app has no admin-only feature.
- Assign goals to a member or to Shared. Filter the list by owner, status, and
  category.
- Record a description, tags, category, target date, and completion date.
- Track To Do, In Progress, and Completed status.
- Add and check off multi-step sub-checklists.
- Attach up to 10 JPEG, PNG, or WebP photo memories per goal (4 MB each).
  Photos are stored separately from SQLite in the uploads directory and served
  only to household members.
- SQLite persistence, health check, aggregate Prometheus metrics, structured
  JSON error logs, non-root container, and API tests.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

In the homelab, Traefik checks the household client certificate and passes its
name (CN) and role (OU) to the app; `src/identity.js` (the same file in every
homelab app) reads them only when `IDENTITY_REQUIRED=true`. A person becomes a
household member (and can own goals) on their first visit. Locally, pretend to
be someone instead:

```sh
DEV_IDENTITY=member:alice npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/bucketlist.sqlite`; photos default to `./data/uploads`. Set `PORT`,
`HOST`, `DB_PATH`, or `UPLOAD_DIR` to override the listener, database file, or
photo directory. With `METRICS_PORT` set, `/metrics` is served only on that
port.

Run the API tests with `npm test`.

## API and operations

- `GET /healthz` checks service/database health. `GET /metrics` exposes
  aggregate goal/status/photo counts and database availability, size, WAL
  size, and query duration, plus `homelab_authz_denied_total`. Metrics have no
  user or goal labels.
- `GET /api/me` returns the person and role from the certificate. All goal,
  member, and photo APIs answer 401 without a personal certificate.
- `GET /api/members` lists the people who have visited, for owner assignment.
- `GET/POST /api/goals`, `GET/PUT/DELETE /api/goals/:id` list and manage goals.
  The list supports `status`, `category`, and `owner` filters.
- `POST /api/goals/:id/photos`, `GET/DELETE /api/photos/:id` manage private
  JPEG, PNG, and WebP photo files. Uploads are limited to 4 MB each and 10
  photos per goal.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the SQLite database and photo files under `/data`. Mount persistent storage at
`/data`; back up both the database and `/data/uploads` together. Restrict
access at the trusted network/Ingress layer and enforce the homelab's mTLS
policy. Structured error logs omit goal content and user identifiers. SQLite and photo contents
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
