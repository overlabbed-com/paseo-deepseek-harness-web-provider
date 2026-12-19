const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["", "0", "false", "no", "off"]);

/**
 * Parse the watcher's DRY_RUN env contract. The ConfigMap uses "true"/"false";
 * an unrecognised value fails closed rather than silently leaving live PRs on.
 * @param {unknown} value
 * @returns {boolean}
 */
export function resolveDryRun(value) {
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  throw new Error(
    `DRY_RUN must be one of true, false, 1, 0, yes, no, on, off (got ${JSON.stringify(value)})`,
  );
}

/** @param {string[]} argv @returns {Record<string, any>} */
export function parseRunArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--no-pr") args.noPr = true;
    else if (arg === "--feed") args.feed = argv[++i];
    else if (arg === "--work-dir") args.workDir = argv[++i];
    else args._.push(arg);
  }
  return args;
}

/**
 * Resolve the CLI and the cluster ConfigMap into one dry-run decision. The CLI
 * flag can only turn dry-run on; DRY_RUN=false cannot turn it back off.
 */
/**
 * @param {{argv?: string[], env?: Record<string, string | undefined>}} [options]
 * @returns {Record<string, any>}
 */
export function resolveRunOptions({ argv = [], env = {} } = {}) {
  const args = parseRunArgs(argv);
  return {
    ...args,
    dryRun: Boolean(args.dryRun || resolveDryRun(env.DRY_RUN)),
  };
}
