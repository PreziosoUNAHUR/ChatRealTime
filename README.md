# ChatRealTime — Caso de Estudio de Ingeniería

Aplicación full-stack de mensajería en tiempo real con arquitectura híbrida **REST + WebSockets (Socket.IO)**, autenticación JWT compartida, autorización granular por sala (salas públicas y privadas con membresías), historial paginado por cursor sobre **PostgreSQL 16** + **Prisma 5**, observabilidad estructurada en JSON, testing de integración automatizado e infraestructura contenerizada lista para **Google Cloud Run**.

[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![Socket.IO](https://img.shields.io/badge/Socket.IO-4-010101?logo=socket.io&logoColor=white)](https://socket.io/)
[![Prisma](https://img.shields.io/badge/Prisma-5-2D3748?logo=prisma&logoColor=white)](https://www.prisma.io/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Docker](https://img.shields.io/badge/Docker-Multi--Stage-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)

---

## 1. Problema técnico y alcance del sistema

Construir un sistema de chat en tiempo real que soporte uso en producción implica resolver varios desafíos que suelen quedar incompletos en prototipos convencionales:

1. **Identidad unificada entre HTTP y WebSockets**: los endpoints REST (registro, login, gestión de salas e historial) y la conexión persistente de Socket.IO deben compartir una única política criptográfica de verificación JWT sin duplicar lógica ni exponer secretos por defecto.
2. **Autorización a nivel de recurso (sala), no solo en el handshake**: validar el JWT al abrir el socket no alcanza. Si un cliente autenticado conoce o adivina el UUID de una sala privada, el servidor debe rechazar tanto `joinRoom` y `sendMessage` en tiempo real como `GET /api/rooms/:roomId/messages` en REST.
3. **Resiliencia frente a payloads maliciosos o malformados en WebSockets**: a diferencia de Express, los eventos de Socket.IO no pasan por middlewares HTTP. Todo evento entrante debe validarse con **Zod** estricto y responder mediante acknowledgements (`ack`) tipados sin tumbar el proceso del servidor.
4. **Escalabilidad del historial de mensajes**: cargar todos los mensajes de una sala en una sola consulta degrada latencia y memoria. Se implementa paginación por **keyset/cursor** sobre un índice compuesto `(roomId, createdAt, id)` que garantiza consistencia cronológica incluso ante empates de timestamp.
5. **Operabilidad y verificación automatizada**: logs estructurados en JSON con `correlationId` y redacción de secretos, healthcheck real contra PostgreSQL (`SELECT 1`), imagen Docker multi-stage con usuario no-root y tests de integración end-to-end contra una instancia real de PostgreSQL 16.

### Alcance implementado

- **Backend**: Express 5, Socket.IO 4, Prisma 5, Zod 4, Helmet, `express-rate-limit`, `bcryptjs`, JWT, logging JSON con redacción automática y manejo centralizado de errores.
- **Frontend**: React 19 + Vite 8 + TypeScript + Zustand con estética retro Windows XP / MSN Messenger (`xp.css`), carga incremental de historial por sala, contador de no leídos y temas configurables.
- **Calidad y Operaciones**: Vitest + Supertest + `socket.io-client`, GitHub Actions CI con servicio `postgres:16`, Docker multi-stage + Docker Compose y guía de despliegue en Google Cloud Run (`docs/DEPLOYMENT.md`).

---

## 2. Arquitectura general

```mermaid
flowchart LR
    Client["Cliente Web (React 19 + Vite + Zustand)"]
    REST["API REST (Express 5 + Helmet + Rate Limit)"]
    WS["Capa Tiempo Real (Socket.IO 4 + Zod)"]
    Auth["Modulo JWT Compartido (verifyToken)"]
    RoomAuth["Servicio de Autorizacion por Sala (authorizeRoomAccess)"]
    Prisma["Prisma ORM 5 (Singleton)"]
    DB[("PostgreSQL 16")]

    Client -->|"HTTP + Bearer JWT"| REST
    Client <-->|"WebSocket + auth.token"| WS

    REST --> Auth
    WS --> Auth

    REST --> RoomAuth
    WS --> RoomAuth

    REST --> Prisma
    WS --> Prisma
    RoomAuth --> Prisma
    Prisma --> DB
```

### Decisiones de diseño clave

- **Separación `app.ts` / `server.ts`**: `createServer(overrides)` construye la instancia completa de Express + HTTP + Socket.IO sin abrir puertos automáticamente, permitiendo pruebas de integración deterministas sobre puertos efímeros (`port: 0`) y límites configurables.
- **Middleware de contexto (`requestContextMiddleware`)**: genera o propaga `X-Request-Id` / `x-correlation-id` en cada petición HTTP y cada handshake de Socket.IO, adjuntando un logger hijo que redacta claves sensibles (`password`, `token`, `authorization`, `jwt`, `secret`) y patrones JWT antes de escribir JSON a `stdout`/`stderr`.
- **Fail-fast en producción**: si `NODE_ENV=production` y `JWT_SECRET` falta, tiene menos de 32 caracteres o coincide con un placeholder conocido —o si falta `CORS_ORIGIN` / `CLIENT_URL`— el proceso aborta inmediatamente en el arranque.
- **Healthcheck sin rate-limit**: `GET /health` (y alias `GET /api/health`) se monta antes de los limitadores y ejecuta `SELECT 1` contra PostgreSQL para integrarse con probes de Docker y Google Cloud Run.

---

## 3. Modelo entidad-relación

El esquema relacional definido en [`prisma/schema.prisma`](prisma/schema.prisma) modela usuarios, salas públicas/privadas, membresías explícitas y mensajes indexados para paginación por cursor:

```mermaid
erDiagram
    User {
        uuid id PK
        string email UK
        string password
        Role role "ADMIN | USER"
        datetime createdAt
    }

    Room {
        uuid id PK
        string name UK
        boolean isPrivate "default false"
        datetime createdAt
    }

    RoomMember {
        uuid id PK
        uuid roomId FK
        uuid userId FK
        RoomMemberRole role "OWNER | MEMBER"
        datetime joinedAt
    }

    Message {
        uuid id PK
        string content
        uuid userId FK
        uuid roomId FK
        datetime createdAt
    }

    User ||--o{ Message : "envia"
    Room ||--o{ Message : "contiene"
    User ||--o{ RoomMember : "pertenece"
    Room ||--o{ RoomMember : "autoriza"
```

### Índices y restricciones relevantes

- `User.email` y `Room.name`: restricción `UNIQUE` que protege contra condiciones de carrera (capturadas como `P2002` → HTTP `409`).
- `RoomMember (roomId, userId)`: índice único compuesto `@@unique([roomId, userId])` más índices individuales por `userId` y `roomId` para resolver rápidamente membresías en cada evento del socket y listado de salas.
- `Message (roomId, createdAt, id)`: índice compuesto `@@index([roomId, createdAt, id])` diseñado específicamente para keyset pagination en `GET /api/rooms/:roomId/messages`.
- Borrado en cascada (`onDelete: Cascade`) en las claves foráneas hacia `User` y `Room`.

---

## 4. Diseño de autenticación compartida y autorización por sala

### Flujo unificado de autenticación

1. **Registro (`POST /api/auth/register`)**: valida `email` y `password` (mínimo 8 caracteres, máximo 128) con `z.strictObject` (rechaza campos extra como `role` para impedir escalada de privilegios) y almacena el hash generado con `bcryptjs` (10 rondas).
2. **Login (`POST /api/auth/login`)**: verifica credenciales con mensaje genérico en fallo (`401 Invalid credentials`) y firma un JWT con `{ id, role }`.
3. **Capa REST**: el middleware `verifyToken` extrae `Authorization: Bearer <token>`, valida firma y expiración con `src/utils/jwt.ts` y expone `req.user`.
4. **Capa WebSocket**: `socketAuthMiddleware` intercepta el handshake leyendo `socket.handshake.auth.token` (o header `Authorization`), invoca la misma función `verifyToken` y guarda `socket.data.user`, `socket.data.userId` y `socket.data.role`. Si el token falta, está malformado, tiene firma inválida o expiró, rechaza la conexión con `Authentication error`.

### Política de autorización por sala (`authorizeRoomAccess`)

Tanto los controladores REST (`getRoomMessages`) como los handlers WebSocket (`joinRoom`, `sendMessage`, `typing`) delegan la decisión de acceso en `src/services/room-auth.service.ts`:

| Tipo de sala | Condición de acceso | Comportamiento si no autorizado |
| --- | --- | --- |
| **Pública** (`isPrivate = false`) | Cualquier usuario autenticado (`userId` válido) | — |
| **Privada** (`isPrivate = true`) | Debe existir registro en `RoomMember` para `(roomId, userId)` | REST devuelve `403 FORBIDDEN`; Socket.IO rechaza el evento con `ack { ok: false, error: { code: "FORBIDDEN" } }` sin unir al room ni persistir/emitir mensajes |
| **Inexistente** | `roomId` no encontrado | REST devuelve `404 NOT_FOUND`; Socket.IO devuelve `ack` con `code: "NOT_FOUND"` |

Además, `GET /api/rooms` filtra del lado del servidor para devolver únicamente salas públicas y las salas privadas donde el usuario autenticado es miembro, evitando enumeración de salas privadas.

### Hardening HTTP aplicado

- **Helmet**: cabeceras de seguridad estándar (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, etc.).
- **CORS dinámico**: valida contra lista blanca desde `CORS_ORIGIN` / `CLIENT_URL` (soporta múltiples orígenes separados por coma).
- **Rate limiting en capas** (`express-rate-limit` con cabeceras `draft-8`):
  - General `/api/*`: 300 req / 15 min por IP.
  - Estricto `/api/auth/*`: 20 req / 15 min por IP.
  - Creación de salas `POST /api/rooms`: 10 req / min por IP.
- **Límite de cuerpo JSON**: `16kb` para mitigar abuso de memoria.
- **Anti-spam en WebSockets**: cooldown configurable por socket (`MESSAGE_COOLDOWN_MS`, por defecto `1000ms`), reservando el timestamp antes del `await` en base de datos para cerrar ventanas de carrera.

---

## 5. Contrato de eventos Socket.IO, validación con Zod y API REST

### Handshake Socket.IO

```ts
const socket = io("http://localhost:3000", {
  auth: { token: "<jwt>" },
});
```

### Contrato de eventos WebSocket

Todos los eventos cliente → servidor se validan con **Zod** (`src/sockets/chat.schemas.ts`) y soportan callback de acknowledgement (`ack`) con formato uniforme:
- Éxito: `{ ok: true, data?: ... }`
- Error: `{ ok: false, error: { code, message, details? } }` (además emite evento `error` para clientes sin callback)

| Evento | Dirección | Payload validado (Zod) | Respuesta / Efecto | Códigos de error posibles |
| --- | --- | --- | --- | --- |
| `joinRoom` | Cliente → Servidor | `roomId` (UUID) o `{ roomId: UUID }` (estricto) | Verifica `authorizeRoomAccess(userId, roomId)` y ejecuta `socket.join(roomId)`. Ack: `{ ok: true, data: { roomId } }` | `VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `INTERNAL_ERROR` |
| `leaveRoom` | Cliente → Servidor | `roomId` (UUID) o `{ roomId: UUID }` (estricto) | Ejecuta `socket.leave(roomId)`. Ack: `{ ok: true, data: { roomId } }` | `VALIDATION_ERROR`, `INTERNAL_ERROR` |
| `sendMessage` | Cliente → Servidor | `{ roomId: UUID, content: string (trim, 1..2000) }` (estricto) | Verifica autorización y cooldown, persiste en `Message` y hace broadcast `newMessage` a la sala. Ack: `{ ok: true, data: { message } }` | `VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| `typing` | Cliente → Servidor | `{ roomId: UUID, isTyping: boolean }` (estricto) | Verifica autorización y emite `userTyping` al resto de la sala. Ack: `{ ok: true }` | `VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `INTERNAL_ERROR` |
| `newMessage` | Servidor → Cliente | — | `{ id, content, userId, roomId, createdAt, user: { id, email } }` | — |
| `userTyping` | Servidor → Cliente | — | `{ roomId, userId, isTyping }` | — |
| `error` | Servidor → Cliente | — | `{ code, message, details? }` | — |

### Endpoints REST

| Método | Ruta | Auth / Rol | Descripción |
| --- | --- | --- | --- |
| `GET` | `/health` (y `/api/health`) | Pública | Verifica salud del servicio y conectividad real con PostgreSQL (`SELECT 1`) |
| `POST` | `/api/auth/register` | Pública (rate limit estricto) | Crea cuenta `USER` con contraseña hasheada con `bcrypt` |
| `POST` | `/api/auth/login` | Pública (rate limit estricto) | Autentica credenciales y retorna `{ token, user }` |
| `GET` | `/api/rooms` | Bearer JWT | Lista salas públicas y salas privadas donde el usuario es miembro |
| `POST` | `/api/rooms` | Bearer JWT (`ADMIN`) | Crea sala pública o privada (`{ name, isPrivate?, memberIds? }`) |
| `DELETE` | `/api/rooms/:id` | Bearer JWT (`ADMIN`) | Elimina sala, membresías y mensajes en una transacción |
| `POST` | `/api/rooms/:roomId/members` | Bearer JWT (`ADMIN` u `OWNER`) | Agrega o actualiza membresía de un usuario en una sala privada |
| `DELETE` | `/api/rooms/:roomId/members/:userId` | Bearer JWT (`ADMIN` u `OWNER`) | Revoca acceso de un miembro a una sala privada |
| `GET` | `/api/rooms/:roomId/messages` | Bearer JWT (autorizado en sala) | Historial paginado con `?limit=1..100` y `?cursor=<messageId>` o `?before=<ISO8601\|messageId>` |

Ejemplo de respuesta paginada (`GET /api/rooms/:roomId/messages?limit=50`):

```json
{
  "messages": [
    {
      "id": "b6d9f1b4-...",
      "content": "Hola equipo",
      "userId": "3d1a2c90-...",
      "roomId": "9f82b0d1-...",
      "createdAt": "2026-12-08T22:10:00.000Z",
      "user": { "id": "3d1a2c90-...", "email": "alice@example.com" }
    }
  ],
  "pagination": {
    "limit": 50,
    "hasMore": true,
    "nextCursor": "b6d9f1b4-..."
  }
}
```

---

## 6. Estrategia de testing y CI/CD

### Suite de integración contra PostgreSQL real

Los tests (`Vitest` + `Supertest` + `socket.io-client`) se ejecutan contra una base PostgreSQL 16 real (sin mockear Prisma ni Socket.IO) y se dividen en dos suites en `tests/integration/`:

1. **[`auth-and-security.test.ts`](tests/integration/auth-and-security.test.ts)**:
   - Verificación de `/health` con conectividad DB, header `X-Request-Id` y cabeceras de `Helmet`.
   - Registro, hash real `bcrypt` en PostgreSQL, prevención de emails duplicados (`409`), bloqueo de escalada de privilegios (`role: "ADMIN"` rechazado por Zod) y flujo completo de login.
   - Aplicación de rate limiting estricto en `/api/auth/*` (`429 RATE_LIMITED`).
   - Fail-fast de configuración en producción (`JWT_SECRET` ausente o débil, `CORS_ORIGIN` ausente) y redacción de secretos/JWT en el logger JSON.
2. **[`realtime-chat.test.ts`](tests/integration/realtime-chat.test.ts)**:
   - Rechazo del handshake Socket.IO con JWT ausente, malformado, firmado con secreto incorrecto y expirado.
   - Autorización por sala privada: verifica que el Usuario A no puede listar, hacer `joinRoom`, enviar `sendMessage` ni leer `GET /api/rooms/:roomId/messages` de la sala privada del Usuario B, mientras que el Usuario B sí opera normalmente.
   - Validación Zod en WebSockets: mensajes vacíos, espacios en blanco, mensajes mayores a 2000 caracteres, `roomId` inválidos y payloads `null` son rechazados limpiamente sin afectar la estabilidad del socket.
   - Mensajería E2E en tiempo real entre dos clientes `socket.io-client`, persistencia cronológica en PostgreSQL y paginación completa con `limit`, `cursor` y `before`.

### Pipeline de GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml))

Cada push y pull request ejecuta en **Node.js 22 LTS**:

1. **`backend-verify-and-test`** (con contenedor de servicio `postgres:16`):
   - `npx prisma validate` y `npx prisma generate`
   - `npm run typecheck` (`tsc --noEmit`) y `npm run build`
   - `npx prisma migrate deploy`
   - `npm run test:integration`
2. **`frontend-verify`** (`client/`):
   - `npx tsc --noEmit`
   - `npm run lint` (`oxlint`)
   - `npm run build` (`tsc -b && vite build`)
3. **`docker-build`**:
   - Verifica que la imagen multi-stage de producción (`Dockerfile`, non-root `appuser`, `PORT=8080`, `HEALTHCHECK /health`) construya sin errores.

Para desplegar en producción sobre **Google Cloud Run + PostgreSQL administrado**, consultar la guía completa en [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

---

## 7. Capturas de pantalla y demo

> *Reemplazar los marcadores a continuación con capturas reales del entorno desplegado o un GIF de demostración.*

| Vista | Descripción |
| --- | --- |
| ![Pantalla de Login estilo Windows XP](docs/screenshots/login-placeholder.png) | **Inicio de sesión**: ventana modal clásica con autenticación JWT compartida contra `POST /api/auth/login`. |
| ![Ventana de Chat MSN Messenger](docs/screenshots/chat-placeholder.png) | **Chat en tiempo real**: listado de salas autorizadas, historial paginado, envío en vivo vía Socket.IO y contador de no leídos. |
| ![Selector de Temas XP](docs/screenshots/themes-placeholder.png) | **Personalización**: temas Luna Azul, Plata, Oliva y tono personalizado (`hue-rotate`) desde la barra de tareas. |

- **Demo en vivo (Frontend)**: `https://tu-demo-frontend.example.com` *(pendiente de despliegue)*
- **API Healthcheck (Cloud Run)**: `https://tu-servicio-cloud-run.run.app/health` *(pendiente de despliegue)*

---

## 8. Instrucciones para levantar en local

### Opción A — Stack completo con Docker Compose (`postgres` + `server`)

1. Copiar variables de entorno y ajustar si es necesario:

```bash
cp .env.example .env
```

2. Construir y levantar PostgreSQL 16 + servidor backend:

```bash
docker compose up --build -d
```

3. Aplicar las migraciones de Prisma sobre la base del contenedor:

```bash
npx prisma migrate deploy
```

4. Verificar que el backend responde saludable:

```bash
curl http://localhost:3000/health
```

5. Levantar el frontend React/Vite en desarrollo:

```bash
cd client
npm install
npm run dev
```

Abrir `http://localhost:5173`.

---

### Opción B — Desarrollo manual (backend en hot reload + PostgreSQL en Docker)

1. Instalar dependencias del backend y configurar `.env`:

```bash
npm install
cp .env.example .env
```

2. Levantar solo PostgreSQL 16 (si ya tenés un PostgreSQL local en el puerto `5432`, podés usar `POSTGRES_PORT=5433`):

```bash
docker compose up -d postgres
```

3. Generar Prisma Client y aplicar migraciones:

```bash
npx prisma generate
npx prisma migrate deploy
```

4. Iniciar el servidor backend en modo watch:

```bash
npm run dev
```

5. En otra terminal, iniciar el frontend:

```bash
cd client
npm install
npm run dev
```

### Ejecutar tests de integración localmente

Con PostgreSQL corriendo (asegurate de apuntar `DATABASE_URL` a una base de datos de test dedicada, ya que los tests limpian las tablas entre casos):

```bash
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/chatrealtime_test?schema=public" npx prisma migrate deploy
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/chatrealtime_test?schema=public" npm run test:integration
```

---

## Licencia

Distribuido bajo licencia **MIT**. Ver [`LICENSE`](LICENSE).
