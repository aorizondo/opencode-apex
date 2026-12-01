# Cred — `/cred` + `apex_cred`

Almacén local de credenciales declaradas por el usuario. Complementa a `redact`
(que detecta por forma/regex): aquí apex conoce el literal exacto, así que no
hay falsos positivos ni heurística.

Dos superficies:

- `/cred` (comando TUI): el usuario guarda/lista/elimina credenciales.
- `apex_cred` (herramienta del agente): el agente lista metadatos y abre
  canales temporales para usar una credencial **sin conocer el secreto**.

## Comandos `/cred`

```
/cred set <nombre>=<valor>
/cred set <nombre> <valor|uri>
/cred set <nombre> --from-env VAR
/cred set <nombre> --from-file ruta
/cred set <nombre> --url URL --username U --password P --kind K
/cred set <nombre> --secret.token TOK --field.header x-api-key
/cred get <nombre>
/cred list
/cred rm <nombre>
/cred kdbx status|reload|save
/cred learn <frase libre>      # solo si cred.llm.enabled=true
/cred confirm | /cred discard
```

Notas:

- El TUI no enmascara la entrada: `/cred set nombre=valor` puede quedar en
  historial del terminal. Preferir `--from-env` o `--from-file`.
- `set` acepta URIs como `ssh://user:pass@host:22`; apex extrae
  usuario/password/host/kind.
- `get`/`list` solo muestran metadatos públicos (nunca secretos).
- `rm` elimina la credencial del almacén activo (memoria/KDBX según config).

## KDBX (KeePassXC / KeePass)

Opcional. Cuando `cred.kdbx.enabled=true`, el fichero `.kdbx` es la fuente de
verdad: interoperable con apps externas. apex lo lee al arrancar, vigila cambios
(`watch`) y recarga; los secretos protegidos se añaden al motor de redacción.

```jsonc
{
  "cred": {
    "minLength": 6,
    "kdbx": {
      "enabled": true,
      "path": "~/.config/opencode/apex-creds.kdbx",
      "password": "env:APEX_CRED_KDBX_PASSWORD",
      "keyFile": "",
      "createIfMissing": true,
      "watch": true,
      "group": "apex"
    },
    "llm": { "enabled": false }
  },
  "modules": { "cred": true }
}
```

- `password`/`keyFile`: soportan `env:VAR`, `file:/ruta` o literal. Preferir
  `env:`/`file:` con permisos restrictivos.
- KDBX4 usa Argon2; la apertura se hace con `kdbxweb` + `hash-wasm` (WASM puro).
- `watch`: recarga en cambios externos; si falla, se mantiene el último índice
  válido en memoria.
- Interoperabilidad: KeePassXC u otra app puede editar el `.kdbx`; apex recarga.
  Credenciales creadas por `/cred set` se guardan en el KDBX.

## Herramienta del agente: `apex_cred`

El agente no recibe secretos. Flujo:

1. `apex_cred { action: "list" }` o `get` → metadatos públicos.
2. `apex_cred { action: "open", name: "mi-cred", mode: "auto" }` → crea un
   handle y registra una herramienta efímera `apex_cred_use_<handle>`.
3. El agente llama a `apex_cred_use_<handle>` con acciones seguras; la
   herramienta inyecta el secreto internamente y devuelve salida redactada.
4. `apex_cred { action: "close", handle: "..." }` cierra el canal.

Canales soportados:

- `ssh`: `action: "exec", params: { command }`. Ejecuta por SSH usando `sshpass`
  con `SSHPASS` en entorno (no en argv). Requiere `sshpass`.
- `http`/`http-bearer`/`http-basic`/`api-key`: `action: "request", params: {
  method, url, headers, body }`. Inyecta `Authorization`/API key según tipo.
- `database`: no expone URI ni ejecuta queries directas; usar cliente externo o
  canal ssh si aplica.

La salida del canal pasa por redacción defensiva antes de volver al agente.

## Modelo local opcional (`/cred learn`)

```
cred.llm.enabled: true
/cred learn "la contraseña de fulano es qweasd123"
/cred confirm
/cred discard
```

- El modelo solo propone `{name,value}`; nunca guarda solo.
- La respuesta no incluye el valor (solo nombre y longitud).
- Endpoint local por defecto; remoto solo con `cred.llm.allowRemote=true`.

## Cómo se aplica

- `core/cred.ts`: índice en memoria, variantes redactadas (literal, URL-encoded,
  base64, base64url, JSON-escaped), persistencia cifrada AES-256-GCM con la
  misma clave que `redact` (o KDBX como backing).
- `core/kdbx.ts`: lectura/escritura KDBX vía `kdbxweb` + Argon2 `hash-wasm`.
- `redact.ts` suma los patrones de cred vía getter en cada redacción; un alta
  nueva se aplica sin recompilar el motor.
- La restauración hacia herramientas sigue el camino normal de `redact`
  (`tool.execute.before`).
