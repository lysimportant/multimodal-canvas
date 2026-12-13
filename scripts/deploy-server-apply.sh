#!/usr/bin/env bash
# Applied on the server after the archive SHA-256 was verified. Keep .env.compose and volumes intact.
set -euo pipefail
umask 077

archive_name="${1:?archive name required}"
database_mode="${2:-Auto}"
gateway_mode="${3:-Auto}"
[[ "$archive_name" =~ ^(multimodal-canvas-|\.incoming-)([0-9]{14}-[a-f0-9]{8})\.tar\.gz$ ]] || { echo 'Invalid archive name.' >&2; exit 1; }
release_id="${4:-${BASH_REMATCH[2]}}"
[[ "$release_id" =~ ^[0-9]{14}-[a-f0-9]{8}$ ]] || { echo 'Invalid release id.' >&2; exit 1; }
case "$database_mode" in
  Auto|Local) ;;
  [Nn][Ee][Oo][Nn]) echo 'Neon is no longer supported. Migrate and verify the data separately before deploying with built-in PostgreSQL.' >&2; exit 1 ;;
  *) echo 'Invalid database mode; expected Auto or Local.' >&2; exit 1 ;;
esac
[[ "$gateway_mode" =~ ^(Auto|On|Off)$ ]] || { echo 'Invalid gateway mode.' >&2; exit 1; }

project='/opt/multimodal-canvas'
cd "$project"
[[ -f .env.compose ]] || { echo 'Server .env.compose is missing; no server settings were replaced.' >&2; exit 1; }
[[ "$(uname -m)" == x86_64 ]] || { echo 'Server must be x86_64.' >&2; exit 1; }
[[ -z "${DOCKER_HOST:-}" ]] || { echo 'DOCKER_HOST must be unset on the server.' >&2; exit 1; }
docker_host="$(docker context inspect --format '{{.Endpoints.docker.Host}}')"
[[ "$docker_host" == unix:///* ]] || { echo 'Server Docker context must use a local Unix socket.' >&2; exit 1; }
docker info >/dev/null

containers="$(docker ps -a --filter 'label=com.docker.compose.project=multimodal-canvas-app' --format '{{.Label `com.docker.compose.service`}} {{.ID}}')"
has_service() { grep -q "^$1 " <<< "$containers"; }

runtime_containers=()
while read -r service id; do
  case "$service" in api|worker|migrate) runtime_containers+=("$id") ;; esac
done <<< "$containers"
if [[ -n "${runtime_containers[0]:-}" ]]; then
  # Docker reports only a marker so the connection string stays out of script output.
  external_database="$(docker inspect --format '{{range .Config.Env}}{{if and (gt (len .) 13) (eq (slice . 0 13) `DATABASE_URL=`)}}external{{end}}{{end}}' "${runtime_containers[@]}")"
  if [[ -n "$external_database" ]]; then
    echo 'Existing Canvas containers configure an external DATABASE_URL. Migrate and verify the data separately before deploying with built-in PostgreSQL.' >&2
    exit 1
  fi
fi

if [[ "$database_mode" == Auto ]] && ! has_service api && ! has_service postgres; then
  echo 'Cannot identify an existing local database deployment; pass Local as the second argument for a first deployment.' >&2
  exit 1
fi
if [[ "$gateway_mode" == Auto ]]; then
  if has_service gateway; then gateway_mode=On
  elif has_service web; then gateway_mode=Off
  else echo 'Cannot identify the existing gateway mode; pass On or Off as the third argument.' >&2; exit 1
  fi
fi

stage="$(mktemp -d "$project/.deploy-staging.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
tar -xzf "$archive_name" -C "$stage" compose.yaml docker scripts

unset COMPOSE_ENV_FILES
export COMPOSE_DISABLE_ENV_FILE=1 COMPOSE_PROFILES=''
preview=(docker compose --env-file "$project/.env.compose" -p multimodal-canvas-app -f "$stage/compose.yaml")
if [[ "$gateway_mode" == On ]]; then preview+=(--profile server); fi
"${preview[@]}" config --quiet

configuration="$("${preview[@]}" config --environment)"
if grep -q '^DATABASE_URL=.' <<< "$configuration"; then
  echo 'An external DATABASE_URL is configured. Verify the database migration and remove this setting before deploying.' >&2
  exit 1
fi
if [[ "$gateway_mode" == On ]]; then
  domain="$(sed -n 's/^MC_DOMAIN=//p' <<< "$configuration" | tail -n 1)"
  web_url="$(sed -n 's/^CANVAS_WEB_URL=//p' <<< "$configuration" | tail -n 1)"
  if [[ ! "$domain" =~ ^[A-Za-z0-9.-]+$ || "$web_url" != "https://$domain" ]]; then
    echo 'MC_DOMAIN and HTTPS CANVAS_WEB_URL must match when the gateway is enabled.' >&2
    exit 1
  fi
fi

unset configuration

backup="$project/.deploy-backups/$release_id"
mkdir -p "$backup/docker" "$project/docker"
for path in compose.yaml docker/Caddyfile docker/logging.caddy; do
  if [[ -f "$project/$path" ]]; then cp -p -- "$project/$path" "$backup/$path"; fi
done

if has_service postgres; then
  postgres_container="$(docker ps -q --filter 'label=com.docker.compose.project=multimodal-canvas-app' --filter 'label=com.docker.compose.service=postgres' | head -n 1)"
  [[ -n "$postgres_container" ]] || { echo 'Existing PostgreSQL is stopped; cannot make a pre-deployment backup.' >&2; exit 1; }
  docker exec "$postgres_container" pg_dump -U canvas -d canvas -Fc > "$backup/canvas.pgdump"
  [[ -s "$backup/canvas.pgdump" ]] || { echo 'PostgreSQL backup is empty.' >&2; exit 1; }
  echo "PostgreSQL backup: $backup/canvas.pgdump"
fi

echo "Database: Local PostgreSQL; gateway: $gateway_mode"
echo "Previous Compose files: $backup"
tar -xOzf "$archive_name" images.tar | docker load
install -m 0644 "$stage/compose.yaml" "$project/compose.yaml"
install -m 0644 "$stage/docker/Caddyfile" "$project/docker/Caddyfile"
install -m 0644 "$stage/docker/logging.caddy" "$project/docker/logging.caddy"

compose=(docker compose --env-file .env.compose -p multimodal-canvas-app -f compose.yaml)
if [[ "$gateway_mode" == On ]]; then compose+=(--profile server); fi
"${compose[@]}" config --quiet
"${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 180
"${compose[@]}" ps --all
echo 'Server deployment completed; .env.compose and Docker volumes were preserved.'
