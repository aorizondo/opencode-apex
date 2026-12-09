// Build de la GUI experimental: un único CJS (dist/gui-experimental.cjs) que el paquete exporta como "./gui-experimental".
// Se ejecuta desde la raíz del paquete (`vite build --config client/vite.config.mts`): las rutas son relativas a ella.
// gui() ya incluye el plugin de Solid y deja externos los módulos que provee la app.
import { defineConfig } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

export default defineConfig({
  plugins: [gui({ entry: "client/gui.tsx", outFile: "dist/gui-experimental.cjs" })],
})
