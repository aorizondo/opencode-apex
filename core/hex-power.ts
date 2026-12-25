/** Is the computer running on battery? (Hex tuning waits for the charger unless `hexTuning.onBattery` is on.) Linux only: elsewhere apex cannot tell. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const text = (file: string): string => {
  try {
    return readFileSync(file, "utf8").trim()
  } catch {
    return ""
  }
}

/** `root`: /sys/class/power_supply. A mains or USB supply that is online means the charger is in. Otherwise a discharging battery means battery. */
export function onBattery(platform: NodeJS.Platform = process.platform, root = "/sys/class/power_supply"): boolean {
  if (platform !== "linux" || !existsSync(root)) return false
  let discharging = false
  for (const name of readdirSync(root)) {
    const dir = join(root, name)
    const type = text(join(dir, "type")).toLowerCase()
    if (type === "battery") {
      if (text(join(dir, "status")).toLowerCase() === "discharging") discharging = true
    } else if (type !== "" && text(join(dir, "online")) === "1") return false
  }
  return discharging
}
