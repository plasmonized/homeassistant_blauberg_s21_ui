#!/usr/bin/with-contenv bashio

set -e

APP_PID=""
PG_STARTED="0"
PG_BASE="/data/postgresql"
PG_DATA="$PG_BASE/data"
PG_LOG="$PG_DATA/server.log"

cleanup() {
    set +e
    bashio::log.info "Stoppe Blauberg S21 Ventilation Controller..."
    if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then
        kill -TERM "$APP_PID" 2>/dev/null || true
        wait "$APP_PID" 2>/dev/null || true
    fi
    if [ "$PG_STARTED" = "1" ]; then
        bashio::log.info "Stoppe PostgreSQL Datenbank..."
        su - postgres -c "pg_ctl -D '$PG_DATA' -m fast stop" 2>/dev/null || true
    fi
    exit 0
}

trap cleanup SIGTERM SIGINT

S21_IP=$(bashio::config 's21_ip')
S21_PORT=$(bashio::config 's21_port')
S21_SLAVE_ID=$(bashio::config 's21_slave_id')
MQTT_HOST=$(bashio::config 'mqtt_host')
MQTT_PORT=$(bashio::config 'mqtt_port')
MQTT_USER=$(bashio::config 'mqtt_user')
MQTT_PASSWORD=$(bashio::config 'mqtt_password')
HA_TOKEN=$(bashio::config 'ha_token')
LOG_LEVEL=$(bashio::config 'log_level')
WEB_PORT=$(bashio::config 'web_port')
POLL_INTERVAL=$(bashio::config 'poll_interval')

export S21_IP S21_PORT S21_SLAVE_ID
export MQTT_HOST MQTT_PORT MQTT_USER MQTT_PASSWORD
export HA_TOKEN LOG_LEVEL POLL_INTERVAL
export NODE_ENV="production"

# WICHTIG: Der interne Web-Port ist fest auf 8099 verdrahtet, weil er in
# config.yaml als `ingress_port` und in `ports:` fest hinterlegt ist. HA
# Ingress kann nur mit einem zur Build-Zeit fixen Port arbeiten — eine
# nutzerseitig änderbare "web_port"-Option würde immer wieder zu einem
# Mismatch führen (App lauscht auf Port A, Ingress/Portfreigabe erwartet
# Port B -> Oberfläche komplett unerreichbar). Die Option wird daher nur
# noch geloggt, aber nicht mehr zum Binden verwendet.
if [ -n "$WEB_PORT" ] && [ "$WEB_PORT" != "8099" ]; then
    bashio::log.warning "web_port=$WEB_PORT wird ignoriert – aus technischen Gründen (HA Ingress) ist der Port fest auf 8099 eingestellt."
fi
export PORT="8099"

export DATA_DIR="/data"
export DB_NAME="blauberg"
export DB_USER="blauberg"
export DB_PASS="blauberg"
export DB_HOST="localhost"
export DB_PORT="5432"
export DATABASE_URL="postgres://${DB_USER}:${DB_PASS}@${DB_HOST}:${DB_PORT}/${DB_NAME}"

# Supervisor token is auto-injected by HA as $SUPERVISOR_TOKEN env var
if [ -n "${SUPERVISOR_TOKEN:-}" ]; then
    export HA_API_URL="http://supervisor/core/api"
    bashio::log.info "Home Assistant Supervisor API verfügbar"
fi

# Auto-detect MQTT if Mosquitto addon is installed
if [ -z "$MQTT_HOST" ] && bashio::services.available "mqtt" 2>/dev/null; then
    bashio::log.info "MQTT Service gefunden, auto-konfiguriere..."
    export MQTT_HOST="$(bashio::services mqtt host)"
    export MQTT_PORT="$(bashio::services mqtt port)"
    export MQTT_USER="$(bashio::services mqtt username)"
    export MQTT_PASSWORD="$(bashio::services mqtt password)"
fi

bashio::log.info "Starte Blauberg S21 Ventilation Controller..."
bashio::log.info "S21 Gerät: $S21_IP:$S21_PORT (Slave ID: $S21_SLAVE_ID)"
bashio::log.info "Web-Port: $PORT (fest, Ingress-kompatibel)"

# === PostgreSQL ===
# WICHTIG: Die Datenbank MUSS unter /data liegen — das ist das einzige
# Verzeichnis, das Home Assistant bei Addon-Updates und Neustarts persistiert.
# /var/lib/postgresql liegt im Container-Dateisystem und wird bei jedem
# Update/Neuerstellen des Containers gelöscht (Ursache für Datenverlust).
bashio::log.info "Initialisiere PostgreSQL Datenbank..."

mkdir -p "$PG_DATA"
mkdir -p /run/postgresql
chown -R postgres:postgres "$PG_BASE"
chown postgres:postgres /run/postgresql

# Only run initdb if database was never initialized
if [ ! -f "$PG_DATA/PG_VERSION" ]; then
    bashio::log.info "Erstelle neue Datenbank..."
    su - postgres -c "initdb -D '$PG_DATA'"
fi

# Add trust rule only if not already present
if ! grep -q "127.0.0.1/32 trust" "$PG_DATA/pg_hba.conf" 2>/dev/null; then
    su - postgres -c "echo 'host all all 127.0.0.1/32 trust' >> '$PG_DATA/pg_hba.conf'"
fi

# Remove stale postmaster.pid left behind by a previous unclean stop (e.g. exit 137)
if [ -f "$PG_DATA/postmaster.pid" ] && ! pgrep -x postgres >/dev/null 2>&1; then
    bashio::log.warning "Verwaiste postmaster.pid gefunden – bereinige vor PostgreSQL-Start..."
    rm -f "$PG_DATA/postmaster.pid"
fi

# Start PostgreSQL — log inside data dir (postgres-owned) and wait until ready
if ! su - postgres -c "pg_ctl -D '$PG_DATA' -l '$PG_LOG' -w start"; then
    bashio::log.error "PostgreSQL konnte nicht gestartet werden. Log:"
    cat "$PG_LOG" 2>/dev/null || echo "(kein Log vorhanden)"
    exit 1
fi
PG_STARTED="1"

su - postgres -c "psql -c \"CREATE USER ${DB_USER} WITH PASSWORD '${DB_PASS}';\" 2>/dev/null || true"
su - postgres -c "psql -c \"CREATE DATABASE ${DB_NAME} OWNER ${DB_USER};\" 2>/dev/null || true"

# === Schema ===
cd /app
SCHEMA_HASH=$(sha256sum /app/shared/schema.ts /app/drizzle.config.ts | sha256sum | awk '{print $1}')
SCHEMA_STAMP="/data/.schema-hash"
if [ ! -f "$SCHEMA_STAMP" ] || [ "$(cat "$SCHEMA_STAMP" 2>/dev/null)" != "$SCHEMA_HASH" ]; then
    bashio::log.info "Pushe Datenbank Schema..."
    npm run db:push
    echo "$SCHEMA_HASH" > "$SCHEMA_STAMP"
else
    bashio::log.info "Datenbank Schema unverändert, überspringe db:push."
fi

# === App ===
bashio::log.info "Starte Web-Anwendung..."
node dist/index.cjs &
APP_PID=$!
set +e
wait "$APP_PID"
EXIT_CODE=$?
if [ "$PG_STARTED" = "1" ]; then
    su - postgres -c "pg_ctl -D '$PG_DATA' -m fast stop" 2>/dev/null || true
fi
exit "$EXIT_CODE"
