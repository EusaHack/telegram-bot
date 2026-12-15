# Reporte de Implementación — Watch API Privada (`telegram-bot`)

## 1. Resumen ejecutivo y estado

- **Estado general:** **Completo en código local y pruebas simuladas; pendiente publicación HTTPS y validación en producción/dispositivo real** (no se realizaron commits, push, despliegues ni cambios en infraestructura productiva sin autorización).
- **Resumen:** Se refactorizó la lógica de negocio del bot `telegram-bot` hacia servicios compartidos en `services/`, se mantuvieron intactos todos los comandos existentes de Telegram y se implementó una API HTTP privada (`/api/v1`) con Express 4 enlazada por defecto a `127.0.0.1:3050` para ser publicada detrás de un proxy inverso HTTPS (Nginx/Caddy).
- **Seguridad:** Autenticación independiente del reloj (emparejamiento dinámico con código único vía `/watch_pair` en Telegram + tokens opacos de corta duración, revocación inmediata y token estático opcional estrictamente limitado a lectura), autorización por permiso con denegación por defecto, confirmaciones 2FA de un solo uso por segundo canal (Telegram) para todas las escrituras, rate limiting por IP e identidad, idempotencia, consumo atómico, sanitización de logs y auditoría estructurada en UTC sin secretos ni datos clínicos.
- **Protección crítica aplicada:** El endpoint `POST /api/v1/odoo/db/fecha` se dejó **deshabilitado por defecto** (`WATCH_API_ALLOW_ODOO_DB_WRITE=false`) y restringido únicamente a un parámetro de prueba autorizado (`mi_erp.fecha_prueba`), bloqueando explícitamente cualquier modificación a controles de licencia (`database.expiration_date`, `database.enterprise_code`, `database.expiration_reason`, `database.uuid`).

---

## 2. Diagnóstico inicial y arquitectura final

### Diagnóstico inicial del repositorio
- **Entorno verificado:** Node.js `v22.23.1`, npm `10.9.8`, rama `main` limpia antes de cambios.
- **Dependencias previas:** `@aws-sdk/client-ssm`, `dotenv`, `node-telegram-bot-api` (`2.1.0`, con `Bot`, `bot.api.sendMessage({ chat_id, text })` y `bot.stop()`), `pg`. Sin servidor HTTP ni suite de pruebas previa.
- **Autenticación Telegram existente:** Middleware en `bot.js` que valida `String(ctx.from?.id) === String(process.env.TELEGRAM_USER_ID)` y `ctx.chat?.type === "private"`.
- **Hallazgos críticos detectados durante inspección:**
  1. `commands/odooDatabase.js` cargaba `certs/rds-global-bundle.pem` de forma síncrona al importar el módulo (`fs.readFileSync` en nivel superior), provocando caída inmediata (`ENOENT`) si el archivo no está presente en entornos locales/pruebas. Se corrigió con carga diferida (`loadRdsCa`) manteniendo siempre `rejectUnauthorized: true`.
  2. **Discrepancia en `commands/odooDatabase.js`:** El mensaje de confirmación de `/odoo_update_fecha` muestra `Parámetro: mi_erp.fecha_prueba`, pero el `UPDATE` SQL en `confirmarUpdate` modifica `database.expiration_date` (parámetro de licencia de Odoo). Se preservó el comportamiento actual de Telegram sin alterarlo sin autorización y se protegió estrictamente la Watch API para jamás modificar controles de licencia.
  3. `scripts/cambiar_cita.py` devuelve `paciente` y `doctor` en su JSON de salida; `services/citaService.js` omite explícitamente estos campos para no exponer ni auditar datos clínicos.
  4. El repositorio no contiene configuración de Nginx/Caddy ni archivo `ecosystem.config.js` de PM2; el nombre de app PM2 configurado en `config/apps.js` es `telegram-admin` y el script de despliegue en `scripts/deploy.sh` apunta a `/home/ubuntu/telegram-admin/telegram-bot`.

### Arquitectura final

```mermaid
flowchart LR
    W["Huawei Watch GT 5\n(@system.fetch)"] -->|HTTPS + Bearer Token| P["Proxy Inverso HTTPS\n(Nginx / Caddy)"]
    P -->|HTTP 127.0.0.1:3050| API["Express Watch API\n(/api/v1)"]
    TG["Telegram Bot\n(Long Polling único)"] --> CMD["Handlers Telegram\n(commands/*.js)"]
    API --> MW["Seguridad HTTP\n(Auth, Scopes, RateLimit, Audit)"]
    MW --> CONF["ConfirmationService\n(2FA, 120s, Atómico, Idempotencia)"]
    CONF -. "Código 6 dígitos\n(segundo canal)" .-> TG
    MW --> SVC["Servicios Compartidos\n(services/*.js)"]
    CONF --> SVC
    CMD --> SVC
    SVC --> OS["OS / df / PM2 / deploy.sh"]
    SVC --> AWS["AWS CLI (EC2) & SSM"]
    SVC --> PY["Python3 XML-RPC\n(cambiar_cita.py)"]
    SVC --> PG["PostgreSQL RDS\n(TLS + CA oficial)"]
```

---

## 3. Archivos creados/modificados y dependencias añadidas

### Dependencias añadidas
- `express@^4.21.2` (68 paquetes transitivos, `0 vulnerabilities` reportadas por `npm install`).
- Pruebas ejecutadas con el runner nativo `node --test` de Node 22 (cero dependencias extra de testing).

### Archivos creados
| Archivo | Motivo |
|---|---|
| `services/errors.js` | Clase `AppError` con códigos de dominio y estado HTTP sin exponer stack traces. |
| `services/auditService.js` | Auditoría estructurada en UTC con redacción automática de secretos y datos clínicos. |
| `services/serverService.js` | Lógica compartida de métricas reales de CPU, RAM, disco raíz (`df -h /`) y uptime. |
| `services/pm2Service.js` | Lógica compartida de `pm2 jlist` y formateadores Telegram/Watch. |
| `services/logsService.js` | Lógica compartida de `pm2 logs` con límite acotado (`1..100`), lista blanca de apps y sanitización de secretos. |
| `services/ec2Service.js` | Lógica compartida de AWS EC2 (`describe-instances`, `reboot-instances`) con bloqueo de concurrencia compartido. |
| `services/deployService.js` | Lógica compartida de `scripts/deploy.sh` con bloqueo de concurrencia compartido y salida sanitizada. |
| `services/odooService.js` | Lógica compartida de AWS SSM (`RestartOdooProduction`) con bloqueo de concurrencia compartido. |
| `services/citaService.js` | Validación exacta de ID/estados de cita, ejecución de `scripts/cambiar_cita.py`, bloqueo por cita y omisión de datos clínicos. |
| `services/odooDatabaseService.js` | PostgreSQL RDS con carga diferida de CA oficial (`rejectUnauthorized: true`), validación real de fechas, consultas parametrizadas y bloqueo de claves de licencia. |
| `services/watchAuthService.js` | Emparejamiento `/watch_pair`, tokens de alta entropía hasheados con SHA-256, caducidad, revocación y autorización por permiso (denegar por defecto). |
| `services/confirmationService.js` | Confirmaciones 2FA por Telegram (120s, 3 intentos, consumo atómico, idempotencia y seguimiento de operaciones asíncronas). |
| `api/middleware/security.js` | `X-Request-Id`, cabeceras de seguridad (`nosniff`, `DENY`, `no-store`) y envoltorio JSON homogéneo. |
| `api/middleware/rateLimit.js` | Rate limiting en memoria por IP e identidad con cabecera `Retry-After`. |
| `api/app.js` | Aplicación Express con prefijo `/api/v1`, middlewares de seguridad, rutas de lectura/escritura y manejo global de errores sin stack traces. |
| `api/server.js` | Servidor HTTP en `127.0.0.1` con timeouts y cierre ordenado (`close()` + `closeIdleConnections()`). |
| `commands/watch.js` | Comandos Telegram privados `/watch_pair`, `/watch_devices` y `/watch_revoke`. |
| `docs/openapi.yaml` | Especificación OpenAPI 3.0.3 completa del contrato `/api/v1`. |
| `docs/smartwatch-integration.js` | Ejemplo de integración compatible con `@system.fetch` para Huawei Watch GT 5. |
| `test/services.test.js` | Pruebas unitarias de todos los servicios compartidos y sanitización. |
| `test/api.integration.test.js` | Pruebas de integración HTTP (auth, scopes, 2FA, expiración, concurrencia, idempotencia, rate limit, shutdown). |
| `test/telegram.parity.test.js` | Pruebas de seguridad y comandos del bot de Telegram sin iniciar segundo polling. |
| `REPORTE_IMPLEMENTACION_WATCH_API.md` | Este reporte técnico de implementación. |

### Archivos modificados
| Archivo | Motivo |
|---|---|
| `package.json` / `package-lock.json` | Alta de `express@^4.21.2`, `main: "bot.js"`, scripts `start` y `test`. |
| `.env.example` | Documentación de todas las variables requeridas sin secretos reales. |
| `bot.js` | Refactorización a `createTelegramBot()` y `createRuntime()` para compartir servicios, notificador 2FA Telegram, servidor HTTP único, polling único y cierre ordenado `SIGINT`/`SIGTERM`. |
| `commands/server.js`, `commands/pm2.js`, `commands/logs.js`, `commands/deploy.js`, `commands/ec2.js`, `commands/odoo.js`, `commands/cita.js`, `commands/odooDatabase.js` | Delegación a `services/*` preservando textos, flujos de confirmación y compatibilidad actual de Telegram. |

---

## 4. Tabla de endpoints (`/api/v1`)

| Método | Ruta | Estado | Permiso requerido | Entrada | Códigos HTTP |
|---|---|---|---|---|---|
| GET | `/api/v1/health` | Habilitado | Público (rate-limited por IP) | — | 200, 429 |
| POST | `/api/v1/auth/pair` | Habilitado | Código único de `/watch_pair` | `{ "pairingCode": "...", "deviceName": "..." }` | 200, 400, 401, 429 |
| POST | `/api/v1/auth/revoke` | Habilitado | Bearer válido | — | 200, 401 |
| GET | `/api/v1/server` | Habilitado | `server:read` | — | 200, 401, 403, 429, 503 |
| GET | `/api/v1/pm2` | Habilitado | `pm2:read` | — | 200, 401, 403, 429, 503 |
| GET | `/api/v1/logs` | Habilitado | `logs:read` | Query `lines` (1..100, default 30), `app` (`api`) | 200, 400, 401, 403, 429, 503 |
| GET | `/api/v1/ec2/status` | Habilitado | `ec2:read` | — | 200, 401, 403, 429, 503 |
| GET | `/api/v1/odoo/db/fecha` | Habilitado | `odoo:db:read` | — | 200, 401, 403, 429, 503 |
| POST | `/api/v1/deploy` | Habilitado (requiere 2FA Telegram) | `deploy:write` | Opcional header `Idempotency-Key` | 202, 401, 403, 409, 429, 503 |
| POST | `/api/v1/ec2/restart` | Habilitado (requiere 2FA Telegram) | `ec2:restart` | Opcional header `Idempotency-Key` | 202, 401, 403, 409, 429, 503 |
| POST | `/api/v1/odoo/restart` | Habilitado (requiere 2FA Telegram) | `odoo:restart` | Opcional header `Idempotency-Key` | 202, 401, 403, 409, 429, 503 |
| POST | `/api/v1/cita` | Habilitado (requiere 2FA Telegram) | `cita:write` | `{ "appointmentId": 21527, "state": "cancelled" }` | 202, 400, 401, 403, 409, 429, 503 |
| POST | `/api/v1/odoo/db/fecha` | **Deshabilitado por defecto** (`WATCH_API_ALLOW_ODOO_DB_WRITE=false`) | `odoo:db:write` | `{ "date": "2026-12-31" }` (solo parámetro de prueba `mi_erp.fecha_prueba`) | 202, 400, 401, 403, 409, 429, 503 |
| POST | `/api/v1/confirm` | Habilitado | `operations:confirm` | `{ "operationId": "uuid", "code": "123456" }` | 202, 400, 401, 403, 404, 409, 429 |
| GET | `/api/v1/operations/:id` | Habilitado | `operations:read` | Path `:id` (`operationId`) | 200, 400, 401, 403, 404, 429 |

### Ejemplos JSON reales

**Éxito lectura (`GET /api/v1/server`):**
```json
{
  "ok": true,
  "message": "CPU 4c (0.31) | RAM 2/8GB | Disco 30% | Up 0d 1h 0m",
  "data": {
    "hostname": "FrontProduction",
    "cpu": { "cores": 4, "loadAverage1m": 0.31 },
    "ram": { "usedBytes": 2000000000, "freeBytes": 6000000000, "totalBytes": 8000000000, "usedGb": 2, "totalGb": 8, "usedPercent": 25 },
    "disk": { "raw": "/dev/root 50G 15G 35G 30% /", "filesystem": "/dev/root", "size": "50G", "used": "15G", "available": "35G", "usePercent": "30%", "mount": "/" },
    "uptimeSeconds": 3600,
    "uptimeFormatted": "0d 1h 0m"
  },
  "requestId": "9f6b8e30-..."
}
```

**Confirmación requerida (`POST /api/v1/cita` → HTTP 202):**
```json
{
  "ok": true,
  "message": "Confirma la operación con el código enviado a Telegram",
  "data": {
    "operationId": "b8af50eb-2f12-4ca4-9ce9-e17ef28ff4b3",
    "status": "pending_confirmation",
    "expiresIn": 120,
    "confirmationChannel": "telegram"
  },
  "requestId": "4e17e1e4-..."
}
```

**Error controlado (`401`/`403`/`409`/`429`/`503`):**
```json
{
  "ok": false,
  "message": "No autorizado",
  "error": { "code": "UNAUTHORIZED" },
  "requestId": "42432873-..."
}
```

---

## 5. Seguridad: autenticación, aprovisionamiento, confirmaciones, auditoría y riesgos residuales

- **Autenticación independiente:**
  1. **Flujo recomendado (emparejamiento + token de corta duración):** En Telegram privado, ejecutar `/watch_pair read "Huawei Watch GT 5"` (o `/watch_pair write "Huawei Watch GT 5"`). El bot genera un código único de 8 caracteres (caducidad 120s, máx. 3 intentos). Al enviarlo a `POST /api/v1/auth/pair`, se emite un token aleatorio de 256 bits (`64` hex) con TTL por defecto de 24h (`WATCH_API_TOKEN_TTL_SECONDS=86400`), almacenado únicamente como hash SHA-256 en memoria y comparado en tiempo constante (`crypto.timingSafeEqual`).
  2. **Token estático inicial opcional (`WATCH_API_READ_TOKEN`):** Exige mínimo 32 caracteres y está limitado estrictamente a permisos de lectura (`server:read`, `pm2:read`, `logs:read`, `ec2:read`, `odoo:db:read`). Rotación: actualizar `.env` y reiniciar PM2.
  3. **Revocación inmediata:** Desde Telegram con `/watch_revoke <ID>` o `/watch_revoke all`, o desde el reloj con `POST /api/v1/auth/revoke`.
- **Autorización por operación (denegar por defecto):** Cada endpoint valida su permiso específico mediante `requireScope(...)`. No existe ejecución arbitraria de comandos, SQL, IDs de EC2/SSM ni rutas de archivos.
- **Confirmaciones 2FA por segundo canal:** Toda mutación HTTP genera un código de 6 dígitos guardado como HMAC-SHA256 con sal aleatoria, caducidad 120s, máx. 3 intentos, vinculado a `identityId`, `operation` y argumentos exactos. El código se envía **exclusivamente** al chat privado del propietario vía `bot.api.sendMessage` y **nunca** en la respuesta HTTP. Si el canal Telegram no está disponible, todas las escrituras responden `503 WRITE_CHANNEL_UNAVAILABLE`. Al confirmar (`POST /api/v1/confirm`), el consumo ocurre de forma síncrona/atómica antes de lanzar la ejecución asíncrona.
- **Rate limiting y proxy:** Limitación independiente por IP y por identidad (más estricta en `/auth/pair` y `/confirm`). `trust proxy` desactivado por defecto (`false`); rechaza `true` indiscriminado y admite `"loopback"` para proxy local.
- **Auditoría:** Cada evento emite JSON estructurado con `timestampUtc`, `requestId`, `channel`, `identity`, `operation`, `outcome`, `statusCode`, `durationMs`, redactando automáticamente `token`, `password`, `code`, `paciente`, `doctor`, etc.
- **Riesgos residuales:**
  1. Las sesiones emparejadas y registros de rate-limit/operaciones viven en memoria: al reiniciar PM2, las sesiones emparejadas dinámicamente caducan y requieren un nuevo `/watch_pair` (lo cual es seguro, pero requiere reemparejar tras reinicios).
  2. En Huawei Watch GT 5 puede no existir almacenamiento cifrado hardware accesible a apps de terceros; si el token se guarda en texto plano en el reloj, debe usarse preferentemente perfil `read` o TTL corto con revocación rápida desde Telegram.
  3. El endpoint `/api/v1/logs` depende de patrones regex para sanitizar secretos; aunque cubre los formatos comunes (Bearer, AWS, Telegram, Postgres, `password=`), cualquier formato propietario no estándar podría filtrarse si la aplicación lo imprime en logs.

---

## 6. Variables de entorno requeridas

Definidas sin valores reales en [`.env.example`](.env.example):

| Variable | Obligatoria | Valor por defecto | Descripción |
|---|---|---|---|
| `TELEGRAM_TOKEN` | Sí | — | Token del bot de Telegram |
| `TELEGRAM_USER_ID` | Sí | — | ID numérico del propietario autorizado en Telegram |
| `TELEGRAM_CHAT_ID` | Recomendada | `TELEGRAM_USER_ID` | Chat destino para códigos de confirmación 2FA |
| `ODOO_PASSWORD` | Para `/cita` | — | Contraseña XML-RPC usada por `scripts/cambiar_cita.py` |
| `ODOO_DB_HOST`, `ODOO_DB_PORT`, `ODOO_DB_USER`, `ODOO_DB_PASSWORD`, `ODOO_DB_NAME`, `ODOO_DB_CA_PATH` | Para `/odoo/db/fecha` | Puerto `5432`, CA `certs/rds-global-bundle.pem` | Conexión PostgreSQL RDS con TLS estricto |
| `WATCH_API_ENABLED` | No | `true` | Activa/desactiva el servidor HTTP |
| `WATCH_API_HOST` | No | `127.0.0.1` | Interfaz local de escucha (no exponer `0.0.0.0` a Internet) |
| `WATCH_API_PORT` | No | `3050` | Puerto local de la Watch API |
| `WATCH_API_TRUST_PROXY` | No | `false` | Usar `loopback` detrás de Nginx/Caddy local; nunca `true` |
| `WATCH_API_READ_TOKEN` | Opcional | — | Token estático inicial **solo lectura** (≥ 32 caracteres) |
| `WATCH_API_TOKENS_JSON` | Opcional | — | JSON con tokens preaprovisionados por hash SHA-256 |
| `WATCH_API_TOKEN_TTL_SECONDS` | No | `86400` | Vigencia de tokens emparejados (segundos) |
| `WATCH_API_CONFIRM_TTL_SECONDS` | No | `120` | Vigencia de códigos 2FA (segundos) |
| `WATCH_API_CONFIRM_MAX_ATTEMPTS` | No | `3` | Intentos máximos de confirmación |
| `WATCH_API_RATE_LIMIT_WINDOW_MS`, `WATCH_API_RATE_LIMIT_IP_MAX`, `WATCH_API_RATE_LIMIT_IDENTITY_MAX` | No | `60000`, `60`, `30` | Parámetros de rate limiting |
| `WATCH_API_ALLOW_ODOO_DB_WRITE` | No | `false` | Habilita `POST /api/v1/odoo/db/fecha` solo tras autorización |
| `WATCH_API_ODOO_TEST_PARAM` | No | `mi_erp.fecha_prueba` | Parámetro de prueba permitido (bloquea claves de licencia) |

- **Puerto local configurado:** `127.0.0.1:3050`
- **URL pública final:** `https://TU_DOMINIO/api/v1` *(marcador — no existe configuración de dominio/proxy en el repositorio; definir en FrontProduction)*.

---

## 7. Comandos operativos (instalación, arranque, PM2, HTTPS, curl y rollback)

### Instalación y pruebas
```bash
cd /home/ubuntu/telegram-admin/telegram-bot
npm ci
npm test
```

### Arranque local
```bash
# Generar un token estático de solo lectura de alta entropía (opcional):
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Arrancar bot + Watch API (en 127.0.0.1:3050):
npm start
```

### PM2 en servidor FrontProduction
```bash
# Si ya corre el proceso en PM2 (nombre configurado en config/apps.js: telegram-admin, o el ID/nombre actual en PM2):
pm2 restart telegram-admin --update-env
pm2 logs telegram-admin --lines 50
```

### Publicación detrás de Nginx con HTTPS (ejemplo seguro, sin abrir el puerto 3050 al exterior)
```nginx
server {
    listen 443 ssl http2;
    server_name TU_DOMINIO;

    ssl_certificate /etc/letsencrypt/live/TU_DOMINIO/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/TU_DOMINIO/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    location /api/v1/ {
        proxy_pass http://127.0.0.1:3050/api/v1/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 10s;
        proxy_read_timeout 35s;
    }
}
```
> Configurar `WATCH_API_TRUST_PROXY=loopback` en `.env` al usar Nginx en `127.0.0.1`. Mantener el puerto `3050` cerrado en UFW/Security Groups.

### Pruebas `curl` reproducibles (sin secretos incrustados)
```bash
export WATCH_BASE_URL="http://127.0.0.1:3050/api/v1"
export WATCH_TOKEN="REEMPLAZAR_POR_TOKEN_OBTENIDO"

# 1. Health (sin auth)
curl -sS "$WATCH_BASE_URL/health"

# 2. Estado del servidor
curl -sS -H "Authorization: Bearer $WATCH_TOKEN" "$WATCH_BASE_URL/server"

# 3. Procesos PM2
curl -sS -H "Authorization: Bearer $WATCH_TOKEN" "$WATCH_BASE_URL/pm2"

# 4. Estado EC2
curl -sS -H "Authorization: Bearer $WATCH_TOKEN" "$WATCH_BASE_URL/ec2/status"
```

### Rollback seguro
```bash
# Revertir cambios locales no confirmados en Git:
git checkout -- .
git clean -fd api services docs test commands/watch.js REPORTE_IMPLEMENTACION_WATCH_API.md
npm ci

# En producción (si ya se hubiera desplegado un commit):
git revert <COMMIT_HASH>
npm ci
pm2 restart telegram-admin --update-env
```

---

## 8. Integración smartwatch y verificación en dispositivo real

El código completo está en [`docs/smartwatch-integration.js`](docs/smartwatch-integration.js) (compatible con `import fetch from '@system.fetch'`, con marcadores `TU_DOMINIO` y `accessToken: ''`).

### Pasos de prueba en Huawei Watch GT 5 (dispositivo real)
1. **Verificación de conectividad y TLS:** Configurar `API_URL` con tu dominio HTTPS real y pulsar `testNetwork()` (`/api/v1/health`). Confirmar que devuelve `OK` (si falla con error TLS/certificado, verificar que el proxy envía la cadena intermedia completa `fullchain.pem` y que la CA raíz, p. ej. Let's Encrypt ISRG Root X1, es confiada por HarmonyOS/Watch GT 5).
2. **Conectividad independiente vs Bluetooth:** Probar con el reloj conectado por Bluetooth al teléfono (túnel de red Huawei Health) y, si aplica, con Wi-Fi independiente para confirmar qué rutas de red habilita `@system.fetch` en tu modelo/firmware.
3. **Emparejamiento seguro:** Enviar `/watch_pair read "Huawei Watch GT 5"` a tu bot en Telegram privado, pasar el código a `pairWithCode(codigo)` y comprobar que `server()`, `pm2()`, `ec2()` muestran mensajes compactos legibles en la pantalla circular.
4. **Almacenamiento seguro:** Verificar en el SDK del reloj si existe almacenamiento cifrado (`@system.cipher` / storage privado); no incrustar el token en el paquete compilado (`.rpk`/`.hap`). Si necesitas escrituras, usar `/watch_pair write`, solicitar la operación desde el reloj, leer el código de 6 dígitos en Telegram y confirmar con `confirmOperation(codigo)` + `checkOperationStatus()`.

---

## 9. Pruebas ejecutadas y resultados reales

- **Comando ejecutado:** `npm test` (`node --test test/*.test.js`)
- **Resultado real:** **15 pruebas aprobadas, 0 fallidas, 0 omitidas** (`duration_ms: 1328.58`).
- **Cobertura verificada con mocks:**
  - `test/services.test.js` (9 pruebas): `serverService`, `pm2Service`, `logsService` (límites y sanitización de secretos), `ec2Service` (bloqueo concurrencia y error AWS), `deployService` (concurrencia y sanitización), `odooService` (SSM `InvocationDoesNotExist`, `InProgress`, `ODOO_HEALTHY`), `citaService` (validación exacta de estados y omisión de `paciente`/`doctor`), `odooDatabaseService` (fechas calendario reales, consultas parametrizadas, bloqueo de `database.expiration_date`), `auditService` (redacción de secretos/datos clínicos).
  - `test/api.integration.test.js` (5 pruebas): `GET /health` sin detalles internos, cabeceras de seguridad, 401 sin/con token inválido, lectura completa y 403 en escrituras para token estático de solo lectura, JSON malformado 400 sin stack trace, fallo AWS 503, emparejamiento + no reutilización, `POST /odoo/db/fecha` deshabilitado por defecto y habilitado solo para `mi_erp.fecha_prueba`, flujo 2FA Telegram sin devolver código por HTTP, idempotencia y conflicto 409, aislamiento entre identidades 404, consumo atómico concurrente (202 + 409, una sola ejecución), expiración >120s (409), 3 intentos fallidos (403), revocación inmediata, 503 sin canal Telegram, rate limiting 429 con `Retry-After`, y cierre ordenado sin iniciar segundo polling.
  - `test/telegram.parity.test.js` (1 prueba): seguridad Telegram por usuario/chat privado, `/start`, `/cita` y flujo completo `/watch_pair` → intercambio HTTP → `/watch_devices` → `/watch_revoke all`.
- **Limitaciones (no probadas aquí):** No se probó en el reloj Huawei Watch GT 5 real, ni contra AWS EC2/SSM real, ni contra PostgreSQL RDS/Odoo real, ni contra el proxy HTTPS de FrontProduction.

---

## 10. Decisiones tomadas, discrepancias, pendientes y acciones que requieren autorización

### Decisiones técnicas tomadas sin indicación expresa
1. **Express 4 (`^4.21.2`)** en lugar de Express 5 para máxima estabilidad con Node 22 y manejo explícito con `asyncHandler`.
2. **Carga diferida de `certs/rds-global-bundle.pem`** en `services/odooDatabaseService.js` para evitar que la ausencia del archivo en entornos locales impida cargar el proyecto o correr pruebas, manteniendo siempre `rejectUnauthorized: true`.
3. **Emparejamiento dinámico en Telegram (`/watch_pair`, `/watch_devices`, `/watch_revoke`)** además de `WATCH_API_READ_TOKEN` (solo lectura) para cumplir con credenciales revocables de corta duración.
4. **Operaciones de escritura asíncronas tras `POST /api/v1/confirm` (HTTP 202 + polling `GET /api/v1/operations/:id`)** para evitar timeouts de red en el smartwatch durante reinicios SSM (hasta 3 min) o despliegues (hasta 2 min).

### Discrepancias y pendientes
- **Discrepancia existente en `commands/odooDatabase.js`:** `/odoo_update_fecha` muestra `Parámetro: mi_erp.fecha_prueba` al pedir confirmación, pero `confirmarUpdate` actualiza `database.expiration_date`. No se modificó el comportamiento de Telegram sin autorización; en la Watch API se prohibió expresamente mutar `database.expiration_date` y se dejó `POST /api/v1/odoo/db/fecha` deshabilitado por defecto.
- **Infraestructura HTTPS pendiente:** El repositorio no incluye configuración de Nginx/Caddy ni dominio público; debe configurarse en FrontProduction.
- **Persistencia opcional de sesiones:** Si se desea conservar sesiones del reloj tras reinicios de PM2, deberá definirse un almacén cifrado/restringido (`0600`) con autorización del propietario.

### Acciones que requieren autorización explícita del propietario
1. Revisar y aprobar el `git diff` antes de realizar `git commit`, `git push` y despliegue en FrontProduction.
2. Definir dominio HTTPS y configurar el proxy inverso (Nginx/Caddy) apuntando a `127.0.0.1:3050` con `WATCH_API_TRUST_PROXY=loopback`.
3. Confirmar si `mi_erp.fecha_prueba` existe en `ir_config_parameter` antes de activar `WATCH_API_ALLOW_ODOO_DB_WRITE=true` (y decidir si se corrige también el comando de Telegram `/odoo_update_fecha`).
4. Confirmar el nombre exacto del proceso PM2 en FrontProduction (en logs recientes apareció proceso `6|telegram`, mientras `config/apps.js` referencia `telegram-admin`).

---

## 11. Checklist final de aceptación y resumen `git diff`

- [x] Inspección completa del repositorio sin leer ni exponer secretos de `.env`.
- [x] Servicios compartidos extraídos en `services/` sin duplicar lógica ni crear contextos Telegram falsos.
- [x] Compatibilidad preservada con todos los comandos existentes de Telegram.
- [x] Servidor Express `/api/v1` en `127.0.0.1:3050`, sin exposición directa a Internet y con cierre ordenado.
- [x] Autenticación independiente, scopes deny-by-default, 2FA por segundo canal Telegram, expiración 120s, consumo atómico, 3 intentos, idempotencia y rate limiting.
- [x] Sanitización de logs, omisión de datos clínicos y protección contra modificación de controles de licencia.
- [x] Suite de pruebas unitarias e integración HTTP ejecutada: **15/15 aprobadas**.
- [x] Documentación OpenAPI (`docs/openapi.yaml`), integración smartwatch (`docs/smartwatch-integration.js`), `.env.example` y `REPORTE_IMPLEMENTACION_WATCH_API.md` generados.
- [x] Sin commits, push, deploys ni cambios productivos realizados sin autorización.

### Resumen `git diff --stat` (archivos rastreados modificados)
```text
 .env.example             |  42 ++-
 bot.js                   | 371 ++++++++++++++-------
 commands/cita.js         |  66 +---
 commands/deploy.js       |  35 +-
 commands/ec2.js          |  66 ++--
 commands/logs.js         |  37 +--
 commands/odoo.js         | 128 +++-----
 commands/odooDatabase.js | 103 ++----
 commands/pm2.js          |  42 +--
 commands/server.js       |  50 +--
 package-lock.json        | 826 +++++++++++++++++++++++++++++++++++++++++++++++
 package.json             |   6 +-
 12 files changed, 1252 insertions(+), 520 deletions(-)
```
Más 23 archivos nuevos en `services/`, `api/`, `commands/watch.js`, `docs/`, `test/` y `REPORTE_IMPLEMENTACION_WATCH_API.md`.
