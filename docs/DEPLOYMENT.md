# Deployment Guide — Google Cloud Run & Managed PostgreSQL

This guide documents all runtime environment variables and step-by-step instructions to deploy the **ChatRealTime** backend to **Google Cloud Run** backed by a managed **PostgreSQL 16** database (Cloud SQL, Neon, or Supabase) and the React/Vite frontend to a static host.

---

## 1. Environment Variables Reference

### Backend (`server`)

| Variable | Required in Prod | Default (Dev) | Description |
| --- | :---: | --- | --- |
| `NODE_ENV` | Yes | `development` | Must be `production` in production environments. Activates strict fail-fast startup checks. |
| `PORT` | Yes (injected by Cloud Run) | `3000` (`8080` in Docker) | HTTP/WebSocket listening port. Cloud Run automatically sets `PORT=8080`. |
| `CORS_ORIGIN` | Yes | `http://localhost:5173` | Comma-separated list of allowed frontend origins (e.g. `https://chat.example.com,https://admin.example.com`). Aliases `CLIENT_URL` and `CLIENT_ORIGIN` are also supported. |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string (`postgresql://user:pass@host:5432/db?schema=public&sslmode=require`). |
| `JWT_SECRET` | Yes | `insecure-development-secret` | Signing secret for REST + Socket.IO JWTs. **Must be at least 32 characters and not a default placeholder** in production or the server refuses to boot. |
| `JWT_EXPIRES_IN` | No | `1d` | JWT lifetime (e.g. `15m`, `12h`, `1d`). |
| `LOG_LEVEL` | No | `info` (`silent` in `test`) | Structured JSON log threshold: `debug`, `info`, `warn`, `error`, or `silent`. |
| `API_RATE_LIMIT_WINDOW_MS` | No | `900000` (15 min) | Window duration for general `/api/*` rate limiting. |
| `API_RATE_LIMIT_MAX` | No | `300` | Max requests per IP per window across `/api/*`. |
| `AUTH_RATE_LIMIT_WINDOW_MS` | No | `900000` (15 min) | Window duration for strict `/api/auth/*` rate limiting. |
| `AUTH_RATE_LIMIT_MAX` | No | `20` | Max auth requests per IP per window. |
| `CREATE_ROOM_RATE_LIMIT_WINDOW_MS` | No | `60000` (1 min) | Window duration for `POST /api/rooms`. |
| `CREATE_ROOM_RATE_LIMIT_MAX` | No | `10` | Max room creation attempts per IP per window. |
| `MESSAGE_COOLDOWN_MS` | No | `1000` | Per-socket anti-spam cooldown in milliseconds between `sendMessage` events. |

### Frontend (`client`)

| Variable | Required | Default | Description |
| --- | :---: | --- | --- |
| `VITE_API_URL` | Yes | `http://localhost:3000/api` | Base REST API URL pointing to the Cloud Run service (e.g. `https://chatrealtime-api-xxxx.run.app/api`). |
| `VITE_SOCKET_URL` | Yes | `http://localhost:3000` | Socket.IO server origin (e.g. `https://chatrealtime-api-xxxx.run.app`). |

---

## 2. Prerequisites

- [Google Cloud CLI (`gcloud`)](https://cloud.google.com/sdk/docs/install) authenticated (`gcloud auth login`)
- A GCP project with billing enabled
- Managed PostgreSQL 16 database (Google Cloud SQL for PostgreSQL, Neon, or Supabase)

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export REPO_NAME="chatrealtime"
export SERVICE_NAME="chatrealtime-api"
export IMAGE_URI="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO_NAME}/server:latest"

gcloud config set project "${PROJECT_ID}"
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  sqladmin.googleapis.com
```

---

## 3. Provision Managed PostgreSQL (Cloud SQL Example)

If using **Cloud SQL for PostgreSQL 16**:

```bash
gcloud sql instances create chatrealtime-db \
  --database-version=POSTGRES_16 \
  --tier=db-f1-micro \
  --region="${REGION}"

gcloud sql databases create chatrealtime --instance=chatrealtime-db

gcloud sql users create chatapp \
  --instance=chatrealtime-db \
  --password="REPLACE_WITH_STRONG_DB_PASSWORD"
```

Capture the instance connection name:

```bash
export CLOUD_SQL_CONNECTION=$(gcloud sql instances describe chatrealtime-db --format='value(connectionName)')
```

For Cloud Run Unix-socket connections to Cloud SQL, format `DATABASE_URL` as:

```text
postgresql://chatapp:REPLACE_WITH_STRONG_DB_PASSWORD@localhost/chatrealtime?host=/cloudsql/${CLOUD_SQL_CONNECTION}&schema=public
```

> If using an external managed PostgreSQL (e.g., Neon or Supabase), use their pooled TLS connection string with `?sslmode=require` and omit `--add-cloudsql-instances` below.

---

## 4. Store Secrets in Secret Manager

Generate a cryptographically secure `JWT_SECRET` (64 random bytes in hex):

```bash
openssl rand -hex 32 | gcloud secrets create chatrealtime-jwt-secret --data-file=-
printf '%s' "postgresql://chatapp:REPLACE_WITH_STRONG_DB_PASSWORD@localhost/chatrealtime?host=/cloudsql/${CLOUD_SQL_CONNECTION}&schema=public" \
  | gcloud secrets create chatrealtime-database-url --data-file=-
```

Grant the Cloud Run runtime service account access to both secrets:

```bash
export PROJECT_NUMBER=$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)')
export RUN_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

for SECRET in chatrealtime-jwt-secret chatrealtime-database-url; do
  gcloud secrets add-iam-policy-binding "${SECRET}" \
    --member="serviceAccount:${RUN_SA}" \
    --role="roles/secretmanager.secretAccessor"
done
```

---

## 5. Build and Push the Production Container Image

Create an Artifact Registry repository (once):

```bash
gcloud artifacts repositories create "${REPO_NAME}" \
  --repository-format=docker \
  --location="${REGION}" \
  --description="ChatRealTime container images"

gcloud auth configure-docker "${REGION}-docker.pkg.dev"
```

Build and push using the multi-stage `Dockerfile`:

```bash
docker build -t "${IMAGE_URI}" .
docker push "${IMAGE_URI}"
```

---

## 6. Run Prisma Database Migrations

Before routing production traffic to a new revision, apply versioned migrations from `prisma/migrations/`:

```bash
# Locally (via Cloud SQL Auth Proxy or direct TLS DATABASE_URL):
DATABASE_URL="postgresql://..." npx prisma migrate deploy
```

Or run migrations inside Cloud Run as an isolated one-off job using a migration image / CI deploy step before `gcloud run deploy`.

---

## 7. Deploy Backend to Google Cloud Run

Socket.IO uses long-lived WebSocket connections and HTTP long-polling fallback, so configure:
- **`--session-affinity`**: pins Socket.IO handshake + polling packets to the same container instance.
- **`--timeout=3600`**: keeps WebSocket connections open up to 60 minutes without premature proxy disconnects.
- **`--min-instances=1`** (recommended in production): avoids cold-start latency and maintains warm WebSocket capacity.
- **Health check probe**: Cloud Run startup/liveness checks against `GET /health` verify live PostgreSQL connectivity (`SELECT 1`).

```bash
gcloud run deploy "${SERVICE_NAME}" \
  --image="${IMAGE_URI}" \
  --region="${REGION}" \
  --platform=managed \
  --allow-unauthenticated \
  --port=8080 \
  --timeout=3600 \
  --session-affinity \
  --min-instances=1 \
  --max-instances=5 \
  --cpu=1 \
  --memory=512Mi \
  --add-cloudsql-instances="${CLOUD_SQL_CONNECTION}" \
  --set-env-vars="NODE_ENV=production,CORS_ORIGIN=https://your-frontend.example.com,JWT_EXPIRES_IN=1d,LOG_LEVEL=info" \
  --set-secrets="JWT_SECRET=chatrealtime-jwt-secret:latest,DATABASE_URL=chatrealtime-database-url:latest"
```

> **Horizontal scaling note**: When running more than 1 Cloud Run instance (`--max-instances > 1`), attach the official `@socket.io/redis-adapter` backed by Memorystore for Redis so `io.to(roomId).emit(...)` broadcasts propagate across instances.

---

## 8. Verify Deployment

```bash
export SERVICE_URL=$(gcloud run services describe "${SERVICE_NAME}" --region="${REGION}" --format='value(status.url)')
curl -sS "${SERVICE_URL}/health"
```

Expected response (`200 OK`):

```json
{
  "status": "ok",
  "database": "connected",
  "uptimeSeconds": 12,
  "timestamp": "2026-12-08T22:00:00.000Z"
}
```

---

## 9. Deploy Frontend (`client/`)

Build the static bundle with production environment variables pointing to your Cloud Run URL:

```bash
cd client
VITE_API_URL="${SERVICE_URL}/api" \
VITE_SOCKET_URL="${SERVICE_URL}" \
npm run build
```

Deploy `client/dist/` to Vercel, Cloudflare Pages, Netlify, or Firebase Hosting, and ensure the final frontend URL matches `CORS_ORIGIN` configured on Cloud Run.
