/**
 * `core/voice/code-switch-data.ts` — the word lists of the mixed-language read (core/voice/code-switch.ts).
 * ENGLISH_TERMS: common English dev and tech words, product and brand names, lowercase; a term with a space is a
 * phrase and matches its words in order. SPANISH_WORDS: common Spanish words that are never read as English, even
 * when their spelling looks foreign (no accent, no ñ). Both are plain data: edit the lists, not the detector.
 */

export const ENGLISH_TERMS: readonly string[] = [
  // Git and code review
  "commit", "commits", "branch", "branches", "feature", "features", "merge", "merges", "rebase", "rebases",
  "pull", "pulls", "push", "pushes", "fetch", "clone", "checkout", "stash", "fork", "forks", "squash", "revert",
  "pull request", "pull requests", "merge request", "merge requests", "code review", "feature branch", "main branch",
  "merge conflict", "merge conflicts", "cherry pick", "source code", "code base", "dead code", "release notes",
  "tag", "tags", "release", "releases", "hotfix", "patch", "patches", "changelog", "diff", "repo", "repository",
  "repositories", "gitignore", "monorepo", "workspace", "workspaces",
  // Build, deploy, run
  "build", "builds", "rebuild", "deploy", "main", "redeploy", "redeploys", "rollout", "hotfixes", "deploys", "deployment", "deployments", "pipeline", "pipelines",
  "lockfile", "lockfiles", "bundle", "bundles", "bundler", "compiler", "linter", "lint", "runner", "runtime",
  "script", "scripts", "container", "containers", "cluster", "clusters", "daemon", "daemons", "sandbox", "proxy",
  "proxies", "tunnel", "tunnels", "server", "servers", "client", "clients", "staging", "production", "rollback",
  "snapshot", "snapshots", "timeout", "timeouts", "retry", "retries", "crash", "crashes", "reset", "setup",
  "config", "configs", "update", "updates", "upgrade", "upgrades", "install", "installer", "package", "packages",
  "dependency", "dependencies", "version", "versions", "module", "modules", "library", "libraries", "framework",
  "frameworks", "plugin", "plugins", "extension", "extensions", "addon", "addons", "wrapper", "parser", "stream",
  "streams", "streaming", "buffer", "buffers", "socket", "sockets", "websocket", "thread", "threads", "cache",
  "caches", "cached", "cookie", "cookies", "store", "state", "hook", "hooks", "middleware", "endpoint", "endpoints",
  "webhook", "webhooks", "token", "tokens", "workflow", "workflows", "job", "jobs", "queue", "queues", "worker",
  "workers", "cron", "schedule", "scheduler", "monitor", "monitoring", "logging", "log", "logs", "debug", "debugger",
  "debugging", "error", "errors", "warning", "warnings", "stack", "stacks", "trace", "traces", "stack trace",
  "hot reload", "rate limit", "rate limits", "timeout", "health check", "uptime", "downtime", "backup", "backups",
  "restore", "migration", "migrations", "schema", "schemas", "database", "databases", "query", "queries", "index",
  "table", "tables", "column", "columns", "row", "rows", "seed", "seeds",
  // Issues, tests, process
  "issue", "issues", "bug", "bugs", "fix", "fixes", "fixed", "refactor", "refactors", "refactoring", "test",
  "tests", "testing", "unit test", "unit tests", "e2e", "mock", "mocks", "stub", "stubs", "spy", "fixture",
  "fixtures", "coverage", "benchmark", "benchmarks", "feedback", "meeting", "meetings", "deadline", "deadlines",
  "sprint", "sprints", "backlog", "roadmap", "stakeholder", "stakeholders", "onboarding", "scrum", "kanban",
  "standup", "milestone", "milestones", "ticket", "tickets", "reviewer", "reviewers", "approve", "approved",
  "wip", "todo", "checklist", "dashboard", "dashboards", "report", "reports", "template", "templates",
  // Code and data
  "apex", "slash", "api", "apis", "sdk", "cli", "gui", "ui", "ux", "url", "urls", "uri", "http", "https", "json", "yaml", "xml",
  "html", "css", "sql", "regex", "string", "strings", "boolean", "array", "arrays", "object", "objects", "null",
  "undefined", "async", "await", "promise", "promises", "callback", "callbacks", "event", "events", "listener",
  "listeners", "handler", "handlers", "input", "output", "default", "props", "component", "components", "render",
  "rendering", "frontend", "backend", "fullstack", "full stack", "devops", "dev", "prod", "env", "environment",
  "environments", "variable", "variables", "function", "functions", "method", "methods", "class", "classes",
  "interface", "interfaces", "type", "types", "generic", "generics", "enum", "enums", "iterator", "stream",
  "file", "files", "folder", "folders", "directory", "directories", "path", "paths", "link", "links", "copy",
  "paste", "shortcut", "shortcuts", "click", "scroll", "swipe", "tap", "drag", "drop", "dropdown", "toggle",
  "modal", "popup", "tooltip", "menu", "button", "buttons", "form", "forms", "field", "fields", "label", "labels",
  "layout", "grid", "theme", "themes", "font", "fonts", "icon", "icons", "image", "images", "video", "videos",
  "audio", "microphone", "speaker", "speakers", "headset", "bluetooth", "wifi", "online", "offline", "login",
  "logout", "signup", "sign up", "sign in", "log in", "log out", "password", "passwords", "username", "email",
  "emails", "account", "accounts", "admin", "root", "user", "users", "role", "roles", "permission", "permissions",
  "scope", "scopes", "session", "sessions", "prompt", "prompts", "chat", "chats", "agent", "agents", "model",
  "models", "embedding", "embeddings", "context", "memory", "tool", "tools", "skill", "skills", "subagent",
  "subagents", "stream", "benchmark", "dataset", "datasets", "training", "inference", "fine tune", "fine tuning",
  "machine learning", "deep learning", "open source", "continuous integration", "boolean", "linter", "ok", "okay",
  "smartphone", "software", "hardware", "startup", "freelance", "link", "online", "hashtag", "like", "likes",
  "follow", "followers", "post", "posts", "feed", "trending", "viral", "stream", "live", "podcast", "newsletter",
  "reset", "read only", "readonly", "write", "read", "delete", "undo", "redo", "save", "load", "export", "import",
  "upload", "uploads", "download", "downloads", "sync", "syncing", "backup", "preview", "previews", "draft", "drafts",
  "mode", "modes", "dark mode", "light mode", "toast", "alert", "alerts", "notification", "notifications", "badge",
  // Brands and products
  "github", "gitlab", "bitbucket", "git", "docker", "kubernetes", "npm", "pnpm", "yarn", "node", "bun", "deno",
  "python", "javascript", "typescript", "react", "vue", "angular", "svelte", "nextjs", "linux", "windows", "macos",
  "android", "iphone", "ios", "opencode", "vercel", "netlify", "heroku", "aws", "azure", "gcp", "google", "slack",
  "notion", "figma", "stripe", "openai", "anthropic", "claude", "gemini", "kokoro", "whisper", "hindsight",
  "chrome", "firefox", "safari", "terminal", "shell", "zoom", "teams", "discord", "telegram", "whatsapp",
  "instagram", "facebook", "twitter", "youtube", "spotify", "netflix", "amazon", "apple", "microsoft", "iphone",
  "ipad", "airpods", "playstation", "xbox", "nintendo", "tesla", "uber", "airbnb", "linkedin", "reddit", "wikipedia",
  "stackoverflow", "stack overflow", "postgres", "postgresql", "mysql", "redis", "mongodb", "sqlite", "nginx",
  "apache", "jenkins", "terraform", "ansible", "prometheus", "grafana", "sentry", "datadog", "postman", "insomnia",
  "vscode", "neovim", "vim", "emacs", "sublime", "jetbrains", "webstorm", "intellij", "xcode", "android studio",
  "tailwind", "bootstrap", "jquery", "express", "fastify", "nest", "django", "flask", "rails", "laravel", "spring",
  "lodash", "axios", "jest", "vitest", "mocha", "cypress", "playwright", "selenium", "eslint", "prettier", "webpack",
  "vite", "esbuild", "rollup", "babel", "swc", "zod", "prisma", "drizzle", "supabase", "firebase", "auth0", "okta",
  "oauth", "jwt", "ssh", "ssl", "tls", "dns", "cdn", "vpn", "ftp", "smtp", "grpc", "graphql", "rest", "soap",
  "openapi", "swagger", "markdown", "latex", "unicode", "utf", "ascii", "emoji", "gif", "png", "jpeg", "svg", "pdf",
  "csv", "zip", "tar", "pip", "conda", "cargo", "rust", "golang", "java", "kotlin", "swift", "scala", "elixir",
  "haskell", "lua", "perl", "ruby", "php", "cobol", "fortran", "matlab", "tensorflow", "pytorch", "keras",
  "pandas", "numpy", "jupyter", "colab", "kaggle", "huggingface", "ollama", "llama", "mistral", "deepseek", "grok",
  "chatgpt", "copilot", "cursor", "windsurf", "devin", "langchain", "llamaindex", "bigquery", "snowflake", "databricks",
  "lambda", "s3", "ec2", "cloudflare", "digitalocean", "linode", "hetzner", "easypanel", "coolify", "traefik",
  "caddy", "letsencrypt", "certbot", "wireguard", "tailscale", "ngrok", "localhost",
];

export const SPANISH_WORDS: readonly string[] = (
  "a al algo algún alguna algunas alguno algunos allá allí ahí aquí ahora antes años año aunque bajo bien buen " +
  "buena buenas bueno buenos cada casi cómo como con contra cual cuando cuánto de del desde donde dos durante " +
  "e el él ella ellas ellos el en entre era eres es esa ese eso esta estar este esto estos estas fue ha había " +
  "hace hacer han hasta hay hoy la las le les lo los más me mi mis mucho muy nada ni no nos nosotros nuestro o " +
  "os otra otro otros para pero poco por porque pues que quien qué se sea según ser si sí sin sobre sólo solo " +
  "son soy su sus también tan tanto te tener ti tiene tienen todo todos tu tus un una unas uno unos y ya yo " +
  "haz haces hago hacemos lanza lanzar revisa revisar mira mirar dime dame dale pon pone pongo quita quitar " +
  "abre abrir cierra cerrar guarda guardar envía enviar lee leer escribe escribir crea crear borra borrar " +
  "cambia cambiar arregla arreglar prueba probar ejecuta ejecutar instala instalar corre correr sube subir " +
  "baja bajar espera esperar termina terminar empieza empezar sigue seguir falla fallar falló funciona funcionar " +
  "funcionó encontró encontrar buscar busca revisó usa usar uso usó ve ver visto hizo hice dijo dice decir " +
  "puede pueden podría poder quiero quieres queremos debe deben debería tenemos tengo tienes hay tener " +
  "vamos voy va van estoy está están estaba estamos sé sabe saber hablo habla hablar pregunta preguntar " +
  "respuesta responde responder necesito necesitas necesita tiempo tiempos día días semana mes año hora horas " +
  "minuto minutos momento vez veces cosa cosas parte partes forma manera modo lugar lugares caso casos " +
  "archivo archivos carpeta carpetas código códigos programa programas proyecto proyectos cambio cambios " +
  "error errores problema problemas solución soluciones resultado resultados nuevo nueva nuevos nuevas " +
  "viejo vieja primero primera último última siguiente anterior mismo misma otra mismos mayor menor grande " +
  "pequeño pequeña mejor peor rápido rápida lento lenta fácil difícil importante necesario posible correcto " +
  "correcta actual actualiza actualizar usuario usuarios cliente clientes servidor servidores equipo equipos " +
  "trabajo trabajar trabaja trabajan revisión revisiones cuenta cuentas contraseña clave pantalla botón " +
  "texto mensaje mensajes correo llamada reunión reuniones tarea tareas lista listas nombre nombres número " +
  "creer creen creo creía leer leen lee leo poseer proveer releer cooperar cooperación cooperativa coordinar " +
  "coordinación zoo zoológico kilo kilos kilogramo kilogramos kiwi kiosco koala karate kimono whisky ring karma Kenia " +
  "sí sé dé él tú mí aún qué quién cuál dónde adónde cuándo cómo porqué por qué"
).split(" ").filter((word) => word !== "")
