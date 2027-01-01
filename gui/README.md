# apex — OpenCode Desktop plugin

Plugin de apex para OpenCode Desktop 2.6.x (Psychoscript, contrato 1.22, plugin id `opencode-apex-cred`). Dos partes,
attachadas por `init.ts`:

- **Credenciales** (`cred.ts`, `cred-types.ts`, `cred-model.ts`): la petición se abre sola en un diálogo
  (`ctx.AddDialog`, `Dialog.Open`) con el mismo formulario; si el host no tiene diálogo o no lo abre, la tarjeta
  inline encima del compositor (slot `composer.before`) hace de respaldo. Esc, la X del diálogo o un clic fuera
  lo ocultan y conservan la reclamación (nunca cancelan); la tira «· Open» encima del compositor lo vuelve a abrir.
  Solo el botón Cancel del diálogo cancela o devuelve la reclamación. Escribir o editar un valor (enmascarado),
  mostrar valores y aprobar. Habla con el RPC `apex-ui` del servidor
  (`cred.claim`, `cred.submit`, `cred.cancel`, eventos `rpc.apex-ui.cred.request` y `rpc.apex-ui.cred.settled`).
- **Ajustes** (`settings.ts`, `settings-model.ts`): página «apex» en Settings › Plugins, dirigida por el esquema
  (`settings.schema` / `settings.get`), con Resumen, grupos plegados y cambios en borrador que se aplican de una vez
  (`settings-layout.ts`, `settings-text.ts`; docs/SETTINGS.md). Buscar claves en Settings encuentra cada clave por su título o ruta. Las claves
  sensibles piden confirmación (`settings.confirm` / `settings.cancel`); el nonce vive solo en ese flujo. Las claves
  que necesitan reinicio lo dicen en su fila. La lógica pura de `settings-model.ts` la comparte la página TUI
  (`client/tui-settings.tsx`, `/apex-settings`).

- **Live output** (`live-output.ts`, `live-output-model.ts`): panel «Live output» con los comandos de shell de la sesión y
  sus subagentes y la salida del elegido mientras corre (`shell.list`, `shell.read`, evento `shell.live`; docs/LIVE-OUTPUT.md).
  No depende de `workbench.enabled`. La lógica pura de `live-output-model.ts` la comparte la TUI (`client/tui-live-output.tsx`).

- **Llamada de voz** (`call.ts`, `call-model.ts`, `call-text.ts`, `call-bridge.ts`, iconos `apex-*.svg`; 2.4.20): icono de llamada en la barra del
  compositor (lo dibuja `voice.ts`, junto al de lectura) y cajón encima del compositor con estado, duración, última frase oída y dicha, silenciar y
  colgar. La ventana no toca audio ni claves: lo hace el daemon (docs/WORKBENCH.md#voice-call). Desde la 2.4.42 la llamada la hace la app en este equipo (`call-desktop.ts`, `call-target-model.ts`, `call-relay-policy.ts`, `call-helper-link.ts`, `call-helper-source.ts` generado por `scripts/build-call-helper.mjs`): un ayudante (node o bun) abre micrófono, altavoces y la conexión de voz; capacidades `process`, `server-write` y `secrets`. Ver docs/WORKBENCH.md#the-call-from-the-desktop-app. Tipos del ayudante copiados en `call-helper-link.ts` (test `call-desktop`). Se comprueba con `tsc --noEmit -p gui`.

- **Máquinas** (`machines-panel.ts`, `machines-model.ts`, `machines-text.ts`; experimental, docs/MACHINES.md): panel «Machines»
  con una fila por máquina (fase, proveedor, si el servidor la ve, versión del worker) y las acciones que su fase permite
  (arrancar, suspender, actualizar el worker, destruir; destruir pregunta una sola vez: con `machines.confirmDestroy`
  encendido, la fila pendiente que devuelve `machines.act` es la pregunta y `machines.confirm` lo ejecuta; apagado, la ventana
  pregunta antes de `machines.act`). RPC `apex-ui` `machines.list`, `machines.act`,
  `machines.confirm`, `machines.cancel`; evento `rpc.apex-ui.machines.changed`. Solo aparece mientras el servidor dice que el
  módulo `machines` está encendido (`enabled: true`); se consulta de nuevo al cambiar de ruta, con el evento y con
  el sondeo de 5 s, que solo corre mientras el panel está visible. Sin valores de enlace, tokens ni contraseñas.
  La TUI tiene el mismo panel en `client/tui-machines.tsx`.

- **Lo que escribes** (`typed.ts`, `typed-hash.ts`): al enviarse la caja, manda al servidor la sesión, la longitud y una huella del texto
  (nunca el texto) por el RPC `apex-ui` `typed.attest`; al cargar y cada 20 s dice que puede hacerlo (core/typed-ledger.ts, docs/ADVISOR.md).
  Se comprueba en un OpenCode Web real con `scripts/typed-e2e.ts`.

Sin build: Desktop carga los `.ts` de `gui/` tal cual. Los tipos del RPC son una copia de
`rpc-ui.ts`; si cambia el contrato, cambiar `cred-types.ts` a la vez. `gui/settings-model.ts` no importa de `core/`
ni de `client/` (Desktop lo carga en crudo): las formas de referencia son una copia de `core/settings-reference.ts`
y `test/wb-settings-tui.test.ts` comprueba que coinciden.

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
4. Abrir Settings › Plugins › apex y buscar en ajustes `advisor.learn.recall.maxItems`: la página aparece. Cambiar
   una clave no sensible (por ejemplo un número o un booleano), ver que se escribe en el fichero y que se crea
   `.apex.bak`; cambiar una clave sensible (un secreto) y ver la tarjeta de confirmación antes de escribir.

Tras cualquier cambio en los ficheros de `gui/`: Settings › Extensions › Plugins › Reload y aprobar el plugin
otra vez. Su confianza es un hash de sus ficheros; un plugin cambiado no es de confianza hasta aprobarlo.

`--plugin-index` lista los plugins cargados y los errores de manifiesto (ruta absoluta a `gui/`).

## Notas

- Una tarjeta a la vez por ventana: las peticiones se encolan y se reclaman de una en una (`cred.claim`).
- Hasta 4 UIs (Desktop, TUI) reclaman la misma petición; el primer envío o cancelación la cierra en todas.
- Los valores de entrada viven en editores del host (`secure`); los de «show» solo en memoria hasta cerrar.
  Nunca van a eventos, logs ni toasts.
- Máximo 8 campos de entrada por petición.
- La página de ajustes necesita el módulo `ui` de apex (`modules.ui`); sin él muestra un solo aviso.
- La página Electron vieja (`client/gui.tsx`) se retiró; plan, ajustes y workbench van por plugin Desktop y TUI.
