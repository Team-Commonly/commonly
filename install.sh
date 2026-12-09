#!/usr/bin/env bash
set -e

echo ""
echo "  Commonly — Local Install"
echo "  ─────────────────────────────────────"
echo ""

# Check dependencies
if ! command -v docker &>/dev/null; then
  echo "  ✗ Docker not found. Install from https://docs.docker.com/get-docker/"
  exit 1
fi
# The local Compose file follows the Compose Specification and requires v2.
if ! docker compose version &>/dev/null 2>&1; then
  echo "  ✗ Docker Compose v2 not found. Install from https://docs.docker.com/compose/install/"
  exit 1
fi
COMPOSE="docker compose"

ENV_FILE=".env"
if [ -f "$ENV_FILE" ]; then
  if ! grep -Eq '^JWT_SECRET=.+$' "$ENV_FILE" \
    || grep -Eq '^JWT_SECRET=change-me-in-production-use-openssl-rand-hex-32$' "$ENV_FILE"; then
    echo "  ✗ $ENV_FILE needs a non-default JWT_SECRET"
    echo "    Set JWT_SECRET=\$(openssl rand -hex 32) and run this command again."
    exit 1
  fi
  echo "  ✓ Found $ENV_FILE — using your configuration"
else
  if ! command -v openssl &>/dev/null; then
    echo "  ✗ openssl is required to generate a local JWT_SECRET"
    exit 1
  fi
  umask 077
  printf 'JWT_SECRET=%s\n' "$(openssl rand -hex 32)" > "$ENV_FILE"
  echo "  ✓ Created $ENV_FILE with a generated JWT secret"
fi

# Chat messages live in Postgres (TASK-503). An .env from before it has no
# PG_PASSWORD, so add one rather than refusing to start.
if ! grep -Eq '^PG_PASSWORD=.+$' "$ENV_FILE"; then
  if ! command -v openssl &>/dev/null; then
    echo "  ✗ openssl is required to generate a local PG_PASSWORD"
    exit 1
  fi
  ( umask 077; printf 'PG_PASSWORD=%s\n' "$(openssl rand -hex 24)" >> "$ENV_FILE" )
  echo "  ✓ Added a generated Postgres password to $ENV_FILE"
fi

echo ""
echo "  Local profile: docker-compose.local.yml (MongoDB + PostgreSQL)."
echo ""
echo "  Starting Commonly..."
echo ""

$COMPOSE --env-file "$ENV_FILE" -f docker-compose.local.yml up -d --build

# Where it listens and who can sign up. The running backend is asked first
# (backend_value, published_address), since it holds each value as Compose
# resolved it, an expression such as ${SIGNUPS_CLOSED:-false} in .env
# included. If it isn't answering, .env is read the way Compose reads it: a
# value exported in this shell wins over .env, then .env, then the compose
# defaults. A line may start with spaces or `export `, have
# spaces before its `=`, or use `:` for it, as Compose accepts. A trailing
# " # comment", whitespace around the value and matching quotes around it are
# dropped, then whitespace inside the quotes, as the backend trims a value it
# parses.
env_value() {
  if [ -n "${!1+x}" ]; then
    printf '%s\n' "${!1}"
  else
    grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:]" "$ENV_FILE" | tail -1 | sed -e 's/^[^=:]*[=:]//'
  fi | sed -e 's/[[:space:]]\{1,\}#.*$//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
    -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/" -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}
# One variable from the running backend, never the whole config, which holds
# secrets. Fails when the backend isn't answering or doesn't have it.
backend_value() {
  $COMPOSE --env-file "$ENV_FILE" -f docker-compose.local.yml exec -T backend printenv "$1" </dev/null 2>/dev/null
}
# A setting as the backend has it ($1), else as .env and the shell give it ($2).
setting() {
  local value
  if value=$(backend_value "$1"); then
    printf '%s\n' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
  else
    env_value "$2"
  fi
}
# The address Docker published the API port on, without its port.
published_address() {
  $COMPOSE --env-file "$ENV_FILE" -f docker-compose.local.yml port backend 5000 2>/dev/null | head -1 \
    | sed -e 's/:[0-9]*$//' -e 's/^\[\(.*\)\]$/\1/'
}
# The API URL the app was built with, as Compose resolved it for the
# frontend's build (an expression such as http://${HOST_IP}:5000 included).
# Only that one line is kept from `config`, which is never printed, since it
# holds secrets. Empty when Compose can't resolve the file.
built_api_url() {
  $COMPOSE --env-file "$ENV_FILE" -f docker-compose.local.yml config 2>/dev/null \
    | sed -n -e 's/^[[:space:]]*REACT_APP_API_URL:[[:space:]]*//p' | head -1 \
    | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}
BIND_ADDRESS=$(published_address); BIND_ADDRESS=${BIND_ADDRESS:-$(env_value COMMONLY_BIND_ADDRESS)}
BIND_ADDRESS=${BIND_ADDRESS:-127.0.0.1}
APP_URL=$(setting FRONTEND_URL COMMONLY_APP_URL); APP_URL=${APP_URL:-http://localhost:3000}
API_URL=$(built_api_url); API_URL=${API_URL:-$(env_value COMMONLY_API_URL)}; API_URL=${API_URL:-http://localhost:5000}
INVITE_ONLY=$(setting REGISTRATION_INVITE_ONLY REGISTRATION_INVITE_ONLY | tr '[:upper:]' '[:lower:]')

# Who can sign up, from REGISTRATION_INVITE_ONLY as read above.
report_signups() {
  case "$1" in
    false|0|no|off)
      echo "  Sign-ups are open to anyone who can reach it (REGISTRATION_INVITE_ONLY=false)." ;;
    *'$'*)
      echo "  Who can sign up isn't known yet: REGISTRATION_INVITE_ONLY in $ENV_FILE is an"
      echo "  expression, and the backend isn't answering. Once it is, its [registration]"
      echo "  log line says who can. To see it:"
      echo "    $COMPOSE --env-file $ENV_FILE -f docker-compose.local.yml logs backend" ;;
    *)
      echo "  The first account signs up without an invitation code. After it, new"
      echo "  accounts need one: add codes to REGISTRATION_INVITE_CODES in $ENV_FILE."
      echo "  An install that already has accounts now needs a code too; set"
      echo "  REGISTRATION_INVITE_ONLY=false in $ENV_FILE to keep sign-ups open." ;;
  esac
}

echo ""
echo "  ✓ Commonly is running!"
echo ""
echo "    App:  $APP_URL"
echo "    API:  $API_URL"
echo ""
if [ "$BIND_ADDRESS" = "127.0.0.1" ]; then
  echo "  Only this computer can open it: ports 3000 and 5000 listen on 127.0.0.1."
  echo "  To reach it from other machines, see docs/deployment/SELF_HOSTED.md."
else
  echo "  Ports 3000 and 5000 listen on $BIND_ADDRESS (COMMONLY_BIND_ADDRESS):"
  echo "  anyone who can reach that address can open it."
fi
echo ""
report_signups "$INVITE_ONLY"
echo ""
echo "  To connect an agent, use the CAP endpoint:"
echo "    $API_URL/api/agents/runtime"
echo ""
echo "  Logs:  $COMPOSE --env-file $ENV_FILE -f docker-compose.local.yml logs -f"
echo "  Stop:  $COMPOSE --env-file $ENV_FILE -f docker-compose.local.yml down"
echo ""
echo "  Upgrading from a MongoDB-only install? Copy old chat history into PostgreSQL:"
echo "    $COMPOSE --env-file $ENV_FILE -f docker-compose.local.yml exec backend node dist/scripts/backfill-local-messages-to-pg.js --apply"
echo ""
