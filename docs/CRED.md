# Cred — `/cred`

Secretos declarados explícitamente por el usuario, redactados del contexto del
modelo. Complementa a `redact` (que detecta por forma/regex): aquí apex conoce
el literal exacto, así que no hay falsos positivos ni heurística.

## Sin modelo (siempre disponible)

```
/cred set <nombre>=<valor>
/cred set <nombre> --from-env VAR
/cred set <nombre> --from-file ruta
/cred list
/cred rm <nombre>
```

El TUI de OpenCode no enmascara la entrada: `/cred set nombre=valor` deja el
valor en el historial de comandos del terminal. Usa `--from-env`/`--from-file`
para evitarlo.

## Con modelo local (opcional, off por defecto)

```
cred.llm.enabled: true   # en opencode-apex.jsonc
/cred learn <frase libre>   # "la contraseña de fulano es qweasd123"
/cred confirm                # guarda lo detectado
/cred discard                 # lo descarta
```

El modelo solo propone; nunca guarda solo. La respuesta de `/cred learn` nunca
incluye el valor (solo nombre y longitud) — confirmar no requiere volver a
teclear el secreto. Si `cred.llm.enabled` es `false`, `/cred learn` responde
explicando que hace falta un modelo y sugiere `/cred set` — no es un error.

El endpoint debe ser local (`127.0.0.1`/`localhost`) salvo
`cred.llm.allowRemote: true` explícito: un extractor en la nube sacaría el
secreto de la máquina para identificarlo, que es justo lo que se quiere evitar.

## Config (`opencode-apex.jsonc`)

```jsonc
{
  "cred": {
    "minLength": 6,           // secretos más cortos se rechazan
    "llm": {
      "enabled": false,
      "endpoint": "http://127.0.0.1:11434/v1",
      "model": "qwen2.5:3b",
      "timeoutMs": 4000,
      "allowRemote": false
    }
  },
  "modules": { "cred": true }
}
```

## Cómo se aplica (detalle interno)

- `core/cred.ts` guarda el literal en memoria y lo persiste cifrado
  (AES-256-GCM, misma clave que `redact`) en `ctx.storage["apex:cred"]`.
- Variantes redactadas además del literal: URL-encoded, base64, JSON-escaped.
- `redact.ts` suma los literales como patrones adicionales vía un **getter**
  (`core/redact.ts`), evaluado en cada redacción — dar de alta un secreto
  nuevo se aplica sin recompilar el motor ni reiniciar el plugin.
- La restauración hacia la herramienta sigue el mismo camino que `redact`
  (`tool.execute.before`): el marcador `[SECRET:cred-<nombre>:…]` se descifra
  igual que cualquier otro.
