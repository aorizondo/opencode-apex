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
/cred help                     # manual completo (también /cred sin argumentos)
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

- **Las respuestas de `/cred` se muestran al momento y no quedan en el contexto.**
  Son mensajes `synthetic` con `metadata.apexUiOnly`, entregados con
  `delivery: "queue"` y `resume: true`: la sesión corre un turno que los pone en
  pantalla (la app solo enseña la `description` de un synthetic, así que el texto
  llega como respuesta de ese turno). En una sesión claude-* lo contesta acpbridge,
  gratis y tal cual (el texto empieza por `<!-- acp-notice -->`); en otro modelo,
  un comentario HTML le pide repetir el bloque. Solo la petición de ese turno
  lleva la respuesta: en las siguientes, en las compactaciones y en `generate` el
  módulo quita la respuesta y el eco. Con el servidor en `--log-level debug`, cada
  descarte deja `[apex.cred] context: N respuesta(s) de /cred fuera de la petición`.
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
- `watch`: recarga en cambios externos (se vigila el directorio, así que
  sobrevive a los guardados atómicos de KeePassXC); si falla, se mantiene el
  último índice válido en memoria.
- Todos los secretos del fichero se redactan: dos entradas con el mismo título
  aparecen como `nombre` y `nombre#2`, y una sin título como `entry-<uuid>`.
- El fichero se escribe con permisos `0600`.
- Interoperabilidad: KeePassXC u otra app puede editar el `.kdbx`; apex recarga.
  Credenciales creadas por `/cred set` se guardan en el KDBX.

## Formularios: el secreto no pasa por el chat

Con KDBX activo, `/cred add` y `/cred edit` abren un **formulario** en lugar de
pedir el valor en la línea de comando. El agente puede abrir el mismo formulario
cuando una tarea necesita una contraseña que aún no está guardada.

```
/cred add                 # pide nombre, tipo, secreto, usuario, URL, cabecera y notas
/cred add github          # igual, con el nombre ya puesto
/cred edit github         # datos públicos rellenos; secreto vacío = se conserva
```

`/cred add NOMBRE=VALOR`, `--from-env`, `--from-file` y las URI siguen igual
(sin formulario).

**Cómo funciona.** El servidor MCP `apex` del daemon (el mismo de las
automations) ofrece cuatro tools que en OpenCode aparecen como
`apex_cred_list`, `apex_cred_add`, `apex_cred_edit` y `apex_cred_remove`. Las
tres últimas piden los datos al usuario por **elicitation MCP** (protocolo
2026-07-28) y el daemon los escribe directamente en el `.kdbx`:

1. El agente (o `/cred add`) llama a `apex_cred_add`.
2. OpenCode muestra el formulario. La respuesta va al daemon, no al modelo.
3. El daemon valida (longitud mínima, nombre libre) y, si algo falla, vuelve a
   preguntar explicando el motivo.
4. El daemon guarda en el `.kdbx`; el plugin lo recarga y lo redacta desde ya.
5. Quien llamó recibe solo los metadatos públicos (nombre, tipo, host, usuario).

`apex_cred_remove` pide confirmación con un formulario antes de borrar.

El agente puede proponer `name`, `kind`, `username`, `url` y `header` al llamar a
`apex_cred_add`: llegan al formulario como valores por defecto, que el usuario
puede cambiar. Si hay que volver a preguntar, el formulario conserva lo ya
escrito, salvo el secreto.

**Qué ve cada parte.**

| | Ve el secreto |
|---|---|
| El modelo | No: ni en la llamada ni en el resultado |
| El historial de la sesión | No: `/cred add` ejecuta la tool sin pasar por el modelo |
| Tu pantalla | **Sí, mientras lo escribes**: los formularios MCP no tienen campo oculto |
| OpenCode | En memoria, hasta 10 min tras responder; nunca en disco. Viaja en el evento `form.replied` a los clientes conectados (TUI, app, acceso remoto) |
| El estado entre preguntas (`requestState`) | No: va firmado (no cifrado) y solo lleva nombre y tipo |

**Requisitos.** `cred.kdbx.enabled=true` con su `password` o `keyFile`, y
`modules.events` + `modules.automations` (el servidor MCP `apex`). El plugin le
pasa al daemon la ruta y la clave del `.kdbx` por su API local (127.0.0.1 con
token); el daemon las guarda solo en memoria y las recibe de nuevo en cada ping,
así que sobreviven a un reinicio del daemon. Sin KDBX las tools responden con
un error que explica qué activar.

**Otros harnesses.** El mecanismo es MCP estándar: cualquier cliente que
soporte elicitation en modo `form` y hable 2026-07-28 puede usar estas tools
contra el daemon. Hoy el daemon solo habla 2026-07-28 y la ruta del `.kdbx` la
entrega el plugin de OpenCode.

## Herramienta del agente: `apex_cred`

El agente no recibe secretos. Flujo:

1. `apex_cred { action: "list" }` o `get` → metadatos públicos (nombre, tipo,
   host, usuario; la URL sale sin credenciales ni query).
2. `apex_cred { action: "open", name: "mi-cred" }` → crea un canal y publica una
   herramienta efímera `apex_cred_use_<handle>`. Abrir dos veces la misma
   credencial devuelve el mismo canal.
3. El agente llama a `apex_cred_use_<handle>` las veces que haga falta; apex
   inyecta el secreto y devuelve la salida limpia. `apex_cred { action: "use",
   handle, do, params }` hace lo mismo, por si el host aún no ha refrescado la
   lista de herramientas del turno.
4. `apex_cred { action: "close", handle }` cierra el canal y retira su
   herramienta. `handles` lista los abiertos (máximo 16).

**El destino lo fija la credencial, no el agente.** Si el agente pudiera elegir
host, le bastaría apuntar el canal a un servidor suyo para recibir el secreto:

- `ssh` (`action: "exec", params: { command, stdin?, timeoutMs? }`): host,
  puerto y usuario salen de la credencial (`ssh://host[:puerto]`). La contraseña
  se entrega por `SSH_ASKPASS` (OpenSSH ≥ 8.4): no va en argv ni necesita
  `sshpass`.
- `http-bearer` / `http-basic` / `api-key` (`action: "request", params: {
  method?, path?, headers?, body?, timeoutMs? }`): solo se llama al mismo origen
  (esquema + host + puerto) que la URL guardada; otro origen se rechaza sin
  enviar nada, las redirecciones no se siguen y la cabecera de autenticación no
  se puede sustituir. `api-key` usa la cabecera del campo `header`
  (`x-api-key` por defecto) y el secreto del campo protegido `apiKey`.
- Una credencial sin URL, o de otro tipo (`database`, `generic`), no abre canal.

`mode` en `open` elige cómo presentar el secreto (`auto` por defecto: sigue el
`kind` y la URL de la credencial).

La salida del canal se limpia de cualquier secreto del almacén (y del base64 de
Basic) antes de volver al agente. Un canal cuya credencial se borra se cierra
solo. `apex_cred` no es invocable desde fuera por `tools.run`: el `deny` por
defecto de `events.tools` cubre `apex_*`.

Límite conocido: un comando ssh lo ejecuta el servidor remoto con los permisos
de esa cuenta; el canal protege el secreto, no lo que el agente haga con el
acceso.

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
