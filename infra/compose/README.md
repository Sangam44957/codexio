# Local Compose (Phase 1)

Run from the repository root after `pnpm install` on the host:

```sh
docker compose -f infra/compose/docker-compose.yml up -d
curl http://localhost:3000/healthz
curl http://localhost:3000/readyz
```

The `api` container bind-mounts the workspace and uses the host-installed
dependencies, so no image build or network access is needed inside Docker.
Postgres is reachable only on the Compose network; `api` is published on
`localhost:3000` until the gateway step (1.9).

To verify readiness failure:

```sh
docker compose -f infra/compose/docker-compose.yml stop postgres
curl -i http://localhost:3000/readyz   # 503 application/problem+json
docker compose -f infra/compose/docker-compose.yml start postgres
docker compose -f infra/compose/docker-compose.yml down
```
