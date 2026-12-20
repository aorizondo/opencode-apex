# apex credentials — OpenCode Desktop plugin

Tarjeta inline de credenciales de apex para OpenCode Desktop 2.6.x (Psychoscript, contrato 1.22), encima del
compositor (slot `composer.before`): escribir o editar un valor (enmascarado), mostrar valores y aprobar. Habla con el RPC `apex-ui` del servidor (`cred.claim`,
`cred.submit`, `cred.cancel`, eventos `rpc.apex-ui.cred.request` y `rpc.apex-ui.cred.settled`).

Sin build: Desktop carga `init.ts` y `cred-types.ts` tal cual. Los tipos del RPC son una copia de
`rpc-ui.ts`; si cambia el contrato, cambiar `cred-types.ts` a la vez.

## Probar

1. Arrancar el servidor de OpenCode en loopback (la app debe estar conectada a él).
2. Lanzar la app con la carpeta del plugin:

   ```sh
   /usr/bin/opencode --plugin-dir /ABSOLUTE/PATH/TO/opencode-apex-cred-mobile/gui
   ```

3. Provocar una petición (por ejemplo, `apex` pide añadir una credencial o aprobar un uso) y comprobar que
   aparece la tarjeta «apex» encima del compositor, que la entrada es enmascarada, que un envío inválido
   (kind fuera de lista, campo obligatorio vacío, secreto de menos de 6 caracteres) deja el formulario abierto
   con un mensaje por campo, y que, al contestar por otra vía (móvil o TUI), la tarjeta se cierra.

Tras cualquier cambio en los ficheros de `gui/`: Settings › Extensions › Plugins › Reload y aprobar el plugin
otra vez. Su confianza es un hash de sus ficheros; un plugin cambiado no es de confianza hasta aprobarlo.

`--plugin-index` lista los plugins cargados y los errores de manifiesto (ruta absoluta a `gui/`).

## Notas

- Una tarjeta a la vez por ventana: las peticiones se encolan y se reclaman de una en una (`cred.claim`).
- Hasta 4 UIs (Desktop, TUI) reclaman la misma petición; el primer envío o cancelación la cierra en todas.
- Los valores de entrada viven en editores del host (`secure`); los de «show» solo en memoria hasta cerrar.
  Nunca van a eventos, logs ni toasts.
- Máximo 8 campos de entrada por petición.
- `client/gui.tsx` (plan y ajustes, Electron) sigue sin portar: su manifiesto de Desktop 1.x se ha retirado.
