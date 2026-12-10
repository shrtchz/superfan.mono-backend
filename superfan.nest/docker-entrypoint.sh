#!/bin/sh
set -e

for env_file in /etc/secrets/.env /etc/secrets/env /app/.env /app/env; do
  if [ -f "$env_file" ]; then
    set -a
    eval "$(node - "$env_file" <<'NODE'
const fs = require('fs');
const dotenv = require('dotenv');

const envFile = process.argv[2];
const values = dotenv.parse(fs.readFileSync(envFile));

for (const [key, value] of Object.entries(values)) {
  if (process.env[key] !== undefined) continue;
  const shellValue = "'" + value.replace(/'/g, "'\\\\''") + "'";
  process.stdout.write(`export ${key}=${shellValue}\n`);
}
NODE
    )"
    set +a
    break
  fi
done

DATABASE_URL="${DATABASE_URL:-${PROD_DB_URL:-}}"
export DATABASE_URL

if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL (or PROD_DB_URL) must be configured before starting the API." >&2
  exit 1
fi

echo "Waiting for database to be ready..."

# Wait for PostgreSQL to be available using Node.js connection check
node -e '
const net = require("net");
const url = process.env.DATABASE_URL;
let host = "localhost", port = 5432;
try {
  const u = new URL(url);
  host = u.hostname || "localhost";
  port = parseInt(u.port || "5432", 10);
} catch (e) {
  console.warn("Could not parse DATABASE_URL, skipping wait:", e.message);
  process.exit(0);
}
console.log("Waiting for PostgreSQL at " + host + ":" + port + "...");
let attempts = 0;
function tryConnect() {
  attempts++;
  const s = net.createConnection({ host, port, timeout: 3000 }, () => {
    console.log("PostgreSQL is ready!");
    s.destroy();
    process.exit(0);
  });
  s.on("error", (err) => {
    s.destroy();
    if (attempts >= 30) {
      console.error("PostgreSQL did not become ready in time (" + err.message + ")");
      process.exit(1);
    }
    setTimeout(tryConnect, 1000);
  });
  s.on("timeout", () => {
    s.destroy();
    if (attempts >= 30) {
      console.error("PostgreSQL connection timed out.");
      process.exit(1);
    }
    setTimeout(tryConnect, 1000);
  });
}
tryConnect();
'

echo "Applying database migrations..."
# One-time baseline: databases created before migration history existed already
# have the schema, so mark 0_init as applied instead of re-creating its tables.
if npx prisma db execute --stdin <<'SQL'
SELECT 1 FROM "User" LIMIT 1;
SQL
then
  npx prisma migrate resolve --applied 0_init >/dev/null 2>&1 || true
fi

npx prisma migrate deploy

echo "Database migrations applied successfully."

# Execute the main command
exec "$@"