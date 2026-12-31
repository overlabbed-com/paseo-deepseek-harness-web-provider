import { statSync } from "node:fs";

type ProcessWithAsar = NodeJS.Process & { noAsar?: boolean };

/**
 * Paseo runs provider plugins under Electron's Node helper, whose patched
 * `node:fs` reports every `.asar` path as a virtual directory. DSH app bundles
 * contain `Contents/Resources/app.asar` as a regular file, so the provider must
 * disable that interception for its bundle checks. The previous setting is
 * restored so unrelated Electron archive reads keep their behavior.
 */
export function withAsarInterceptionDisabled<T>(run: () => T): T {
  const target = process as ProcessWithAsar;
  const previous = target.noAsar;
  target.noAsar = true;
  try {
    return run();
  } finally {
    target.noAsar = previous;
  }
}

/** True when the path names a regular file, even when its name ends in `.asar`. */
export function isRegularFileIgnoringAsar(path: string): boolean {
  return withAsarInterceptionDisabled(() => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}
