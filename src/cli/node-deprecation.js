/** harness-mgr v3.0.0 raises `engines.node` to `>=24.0.0` (#300, #502). */
export const NEXT_MIN_NODE_MAJOR = 24;

export const NODE_DEPRECATION_NOTICE =
  'Deprecated: Node.js v20 is EOL and v22 reaches EOL on 2027-04-30; harness-mgr v3.0.0 will require Node.js >= 24.0.0.';

const QUIET_FLAGS = ['--json', '--plain', '-q', '--quiet'];
// `mcp-server` speaks a protocol over stdio; `completion` is evaluated at every shell startup.
const QUIET_COMMANDS = new Set(['mcp-server', 'completion']);

/**
 * Decide whether this invocation should warn about an old Node.js release.
 * The caller writes the result to stderr, never stdout.
 *
 * @param {object} options
 * @param {string} [options.nodeVersion] `process.versions.node`
 * @param {Set<string>} options.flags Parsed CLI flags.
 * @param {Record<string, string | undefined>} options.env
 * @param {string | null} [options.resolvedCmdName] Canonical command name.
 * @param {boolean} [options.isMachineFormat] `--format json|github`
 * @returns {string | null}
 */
export function getNodeDeprecationNotice({ nodeVersion, flags, env, resolvedCmdName = null, isMachineFormat = false }) {
  const major = Number.parseInt(String(nodeVersion ?? ''), 10);
  if (!(major < NEXT_MIN_NODE_MAJOR)) return null;
  if (env.HM_NO_DEPRECATION === '1') return null;
  if (isMachineFormat || QUIET_FLAGS.some((flag) => flags.has(flag))) return null;
  if (resolvedCmdName !== null && QUIET_COMMANDS.has(resolvedCmdName)) return null;
  return NODE_DEPRECATION_NOTICE;
}
