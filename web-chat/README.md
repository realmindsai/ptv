# ptv-chat — deployment

Standalone chat-driven trip planner. Sibling to ptv-web. Spec:
`docs/superpowers/specs/2026-05-19-ptv-chat-design.md`. Plan:
`docs/superpowers/plans/2026-05-19-ptv-chat.md`.

## Local development

```bash
npm run build
PTV_DEV_ID=... PTV_API_KEY=... OPENROUTER_API_KEY=... \
  node dist/index.js chat-serve --port 8086 --host 127.0.0.1
# Open http://127.0.0.1:8086
```

The chat calls a model through OpenRouter (`src/llm/openrouter.ts`), so it
needs `OPENROUTER_API_KEY`. `MODEL` picks the model (default
`anthropic/claude-haiku-4.5`). It reads no Claude Code credentials and no
`~/.claude/` files.

## Production deploy on totoro

### 1. (Optional) Photon geocoder

Nominatim is a token-matching search over OSM names — it misses places when
users say "CERES Environment Park" but OSM has it as "CERES Community Gardens".
Photon (`komoot/photon`, Elasticsearch-backed over the same OSM data) handles
fuzzy match, alt_name, and partial queries.

Build the Photon image and import from the existing Nominatim postgres:

```bash
# On totoro:
mkdir -p ~/docker/photon && cd ~/docker/photon
curl -fsSL -o photon.jar \
  https://github.com/komoot/photon/releases/download/1.1.0/photon-1.1.0.jar
cat > Dockerfile <<'EOF'
FROM eclipse-temurin:21-jre-alpine
WORKDIR /photon
COPY photon.jar /photon/photon.jar
RUN mkdir -p /photon/photon_data
EXPOSE 2322
ENTRYPOINT ["java","-jar","/photon/photon.jar"]
EOF
docker build -t ptv-photon:1.1.0 .

# One-shot import from Nominatim postgres (~10 min for Victoria-scope).
# Replace <password> with the nominatim postgres password
# (docker inspect nominatim | grep NOMINATIM_PASSWORD).
docker volume create photon-data
docker run --rm --name photon-import --network nominatim_default \
  -v photon-data:/photon/photon_data ptv-photon:1.1.0 \
  -data-dir /photon/photon_data -nominatim-import \
  -host nominatim -port 5432 -database nominatim \
  -user nominatim -password '<password>' -languages en
```

Serve compose (`~/docker/photon/docker-compose.yml`):

```yaml
services:
  photon:
    image: ptv-photon:1.1.0
    container_name: photon
    restart: unless-stopped
    networks: [nominatim_default]
    volumes: [photon-data:/photon/photon_data]
    command:
      - -data-dir
      - /photon/photon_data
      # REQUIRED — Photon's Javalin defaults to 127.0.0.1, which blocks
      # other containers on the same network from reaching it.
      - -listen-ip
      - 0.0.0.0
volumes:
  photon-data: { external: true }
networks:
  nominatim_default: { external: true }
```

`docker compose up -d`, then check `docker exec photon wget -qO- 'http://127.0.0.1:2322/api?q=CERES+Brunswick'`.

When wiring into ptv-chat, set `PHOTON_URL=http://photon:2322` — the geocode
tool falls back to Nominatim if Photon is unset or returns nothing.

### 2. Build + start the container

```bash
docker build -f Dockerfile.chat -t ptv-chat:latest .
docker compose -f docker-compose.chat.snippet.yml up -d
curl http://localhost:8086/healthz
curl http://localhost:8086/readyz
```

Expected: `/healthz` → `{"status":"ok","uptime":...}` (liveness: the process is
up). `/readyz` → 200 `{"status":"ready","checks":{...}}` only when the
OpenRouter key authenticates, the logging role can write, and GraphHopper is
reachable from this container; otherwise 503 with a `reason` per failing check.

### 3. Tailnet exposure

Add `ptv-chat` to the Tailscale sidecar's magic-DNS aliases. Reach it at
`http://ptv-chat.magpie-inconnu.ts.net:8086`. No TLS, no auth — tailnet provides
transport security.

## External networks (must already exist on totoro)

| Service       | Network              |
|---------------|----------------------|
| Nominatim     | `nominatim_default`  |
| OSRM AU       | `osrm-au_default`    |
| GraphHopper   | `graphhopper_default`|

`docker network ls` reveals the actual names if they differ.

## Architecture (at a glance)

- Browser SPA (`web-chat/`) bundled by esbuild into `src/chat/static-assets/`.
- Fastify app at `src/chat/` serves the SPA + a single SSE endpoint:
  `POST /api/chat`.
- Each user turn opens an SSE stream for the duration of one agent loop
  against OpenRouter (`runAgentLoop` in `src/llm/openrouter.ts`). Six tools
  are available to the model:
  - `geocode`, `plan`, `bike_route`, `search_stops`, `nearby_stops`, `schedule`.
- Itinerary geometry is streamed to the browser as `path_add` events while
  the model only sees compact summaries — token discipline.
- Conversation state lives in `localStorage`; server is stateless.

## Not yet shipped (open follow-up beads after v1)

- Multi-OD `plan` (single tool call for multi-leg trips).
- Conversation summarization / context compaction.
- Save / share a plan via URL hash.
- Strava popularity overlay on chat-generated paths.
- Voice input.

## Conversation logging (production)

The deployed ptv-chat container writes every chat turn to the central Postgres
on totoro at `postgres.magpie-inconnu.ts.net:5433`, database `ptv_chat`. If
`PTV_CHAT_PG_URL` is unset the logger is a no-op (used for local dev and
tests).

### One-time setup on totoro

```bash
sudo -u postgres psql -p 5433 <<SQL
CREATE ROLE ptv_chat_svc    LOGIN PASSWORD '<svc-pw>';
CREATE ROLE ptv_chat_writer LOGIN PASSWORD '<writer-pw>';
CREATE DATABASE ptv_chat OWNER ptv_chat_svc;
SQL
sudo -u postgres psql -p 5433 -d ptv_chat -f src/chat/log/schema.sql
sudo -u postgres psql -p 5433 -d ptv_chat -v ON_ERROR_STOP=1 -f src/chat/log/reader_role.sql
sudo -u postgres psql -p 5433 -d ptv_chat -c "\password ptv_chat_reader"
```

Place `<writer-pw>` into `.env.sops` as `PTV_CHAT_PG_URL` (see "Secrets" below).
The writer is insert-only on purpose: the internet-facing container holds it.

The reader password does **not** go in `.env.sops`. Compose hands the whole
decrypted file to the container (`env_file: .env`), so a reader URL there would
give the public container the read access the writer role exists to withhold.
Keep it in 1Password and export `PTV_CHAT_PG_READ_URL` in the shell that reads
logs back (`ptv chat-eval replay`, the logging integration test).

### Secrets — SOPS + age

Runtime secrets live encrypted at `.env.sops` in the repo root and decrypt
to a plaintext `.env` at deploy time. Age recipients are configured in
`.sops.yaml` (totoro + catbus host keys + team key in 1Password). The
plaintext `.env` is gitignored.

```bash
# On totoro, every deploy:
cd /tank/code/ptv
git pull
./scripts/decrypt-env.sh         # .env.sops -> .env
docker compose up -d ptv-chat
```

To edit secrets (must run on a machine that has an age private key — totoro
or via 1Password import locally):

```bash
SOPS_AGE_KEY_FILE=~/.config/sops/age/keys.txt sops .env.sops    # opens $EDITOR
```

To rotate or add a key from plaintext, encrypt with `--filename-override` so
SOPS picks up the `\.env\.sops$` rule:

```bash
sops --encrypt --filename-override .env.sops \
     --input-type dotenv --output-type dotenv \
     --output .env.sops .env
```

The `PTV_CHAT_PG_URL` line uses `sslmode=disable` (tailnet is WireGuard-
encrypted; node-postgres v8 treats `sslmode=prefer` as full cert
verification which fails against PG17's self-signed cert).

### What is logged

| Event type        | Source                                  |
|-------------------|-----------------------------------------|
| user_msg          | user's text                             |
| assistant_msg     | full assistant text per turn            |
| tool_call         | tool name + args                        |
| tool_result       | ok flag + result summary string         |
| path_add          | full itinerary (legs, geometry, totals) |
| turn_end / error  | structural events                       |
| ip, user_agent    | request metadata                        |
| origin_lat/lon    | browser geolocation when granted        |

There is no user-facing PII beyond IP. Retention is unlimited for now.
