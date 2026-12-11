import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export const configName = "opencode-shell-guard.json";

export function readClassGraphConfig(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { text: null, config: {}, roots: [] };
    throw error;
  }
  const config = JSON.parse(text);
  const roots = config?.classGraphRoots ?? [];
  if (!config || typeof config !== "object" || Array.isArray(config)
      || ("classGraphRoots" in config && !Array.isArray(config.classGraphRoots))
      || roots.some((root) => typeof root !== "string" || !isAbsolute(root) || root.includes("\0"))) {
    throw new Error("expected an object with classGraphRoots listing absolute directory paths");
  }
  return { text, config, roots };
}

export function canonicalDirectory(path) {
  try {
    const canonical = realpathSync(path);
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

export function enrolledRoot(configDir, directory) {
  try {
    let closest = null;
    for (const entry of readClassGraphConfig(join(configDir, configName)).roots) {
      const root = canonicalDirectory(entry);
      if (!root || (closest && root.length <= closest.length)) continue;
      const local = relative(root, directory);
      if (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`)) closest = root;
    }
    return closest;
  } catch {
    return null;
  }
}
