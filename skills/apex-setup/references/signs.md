# Signs and fixes

| Sign in the log or the behaviour | Meaning | Fix |
| --- | --- | --- |
| `failed to load plugin … target=opencode-apex` | install or version problem | docs/TROUBLESHOOTING.md ("The plugin does not load"); update (section 4) |
| `Duplicate plugin ID` | apex listed under two different strings in two config files | one string everywhere |
| `"<key>" from <file> is ignored: sensitive settings count only from…` | a repository file set a global-only key | move the key to the global config or the personal file |
| `[apex] config invalid (…)` | a layer failed validation; apex dropped it and kept the rest | fix the layer in the warning |
| `rejected malformed JSON or JSONC document` (OpenCode) | a config file does not parse: OpenCode skips that whole file on that reload, plugins listed in it included | fix the syntax, save once |
| `[apex.deprecated]`, "is retired" | old keys or tools | section 6 |
| a setting does not apply | wrong layer, a higher layer wins, a list was replaced, or the file is not watched | `/apex-config`; section 2 |
| tools `apex_*` missing | the module is off, or apex did not load | `apex_stats`; log |
