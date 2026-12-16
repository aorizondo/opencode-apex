/**
 * Palabras de las opciones del formulario móvil (core/cred-ui.ts). De cada grupo de ocho, la
 * página del daemon muestra una sola: la persona la elige en el formulario y el daemon la
 * verifica. La lista va en el código, en minúsculas, sin palabras de rechazo (cancel, deny).
 */

import { randomInt } from "node:crypto"

export const CRED_WORDS: readonly string[] = [
  "apple", "arrow", "aspen", "badge", "baker", "bamboo", "basil", "beach", "bear", "bell",
  "berry", "birch", "bison", "blade", "blaze", "blossom", "bolt", "bonsai", "boots", "brass",
  "bread", "brick", "bridge", "brook", "bugle", "cable", "cactus", "camel", "candle", "canoe",
  "cedar", "cello", "chalk", "cherry", "chess", "cider", "cinder", "clover", "cobalt", "cocoa",
  "comet", "copper", "coral", "cosmos", "cotton", "cougar", "crane", "crater", "cricket", "crown",
  "cubit", "daisy", "dune", "eagle", "easel", "ember", "falcon", "fern", "ferry", "fiddle",
  "flame", "flint", "flute", "forest", "fossil", "fox", "frost", "galaxy", "garnet", "gecko",
  "geyser", "ginger", "glacier", "globe", "gopher", "granite", "grape", "gravel", "guitar", "harbor",
  "hazel", "hedge", "helium", "heron", "hickory", "honey", "hornet", "icicle", "indigo", "iris",
  "ivory", "jade", "jasper", "javelin", "jelly", "jigsaw", "juniper", "kayak", "kettle", "kite",
  "koala", "lagoon", "lantern", "lapis", "larch", "lattice", "lemon", "lilac", "linen", "lotus",
  "lynx", "magnet", "mango", "maple", "marble", "meadow", "meteor", "mirror", "mocha", "moose",
  "mosaic", "mural", "nectar", "nickel", "nimbus", "nutmeg", "oak", "obsidian", "ocean", "olive",
  "onyx", "opal", "orbit", "orchid", "osprey", "otter", "oyster", "paddle", "panda", "panther",
  "pebble", "pelican", "pepper", "pewter", "piano", "pickle", "pigeon", "pine", "pistol", "plum",
  "polar", "poppy", "prism", "puzzle", "quartz", "quill", "rabbit", "radish", "rain", "raven",
  "reef", "ribbon", "river", "rocket", "rosemary", "ruby", "saddle", "saffron", "sage", "salmon",
  "sapphire", "scarlet", "shadow", "sierra", "silver", "sketch", "slate", "sparrow", "spiral", "spruce",
  "squid", "stone", "storm", "sugar", "summit", "sunset", "swan", "tango", "tawny", "thistle",
  "thunder", "tiger", "timber", "topaz", "torch", "tulip", "tundra", "turtle", "umber", "valley",
  "velvet", "violet", "walnut", "walrus", "whale", "willow", "wind", "wolf", "yarn", "yellow",
  "zephyr", "zinc", "zebra", "amber", "anchor", "atlas", "beacon", "bluejay", "comma", "delta",
]

/**
 * Ocho palabras distintas, en orden aleatorio. `random(n)` devuelve un entero en [0, n); por
 * defecto, criptográfico. Fisher-Yates parcial: no repite ninguna.
 */
export function pickCredWords(count = 8, random: (n: number) => number = secureRandom): string[] {
  const pool = [...CRED_WORDS]
  for (let i = 0; i < count; i++) {
    const j = i + random(pool.length - i)
    const swap = pool[i] as string
    pool[i] = pool[j] as string
    pool[j] = swap
  }
  return pool.slice(0, count)
}

function secureRandom(n: number): number {
  return randomInt(n)
}
