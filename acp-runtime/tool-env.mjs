// Compatibility for installed gateway and NotebookLM launchers. Only the
// previous tool settings are eligible; never import unrelated environment
// variables as ACP permissions or builder credentials.
const oldPrefix = "SMOKY_";
export function toolEnv(env) {
  let out = env;
  for (const key of Object.keys(env ?? {})) {
    if (!key.startsWith(oldPrefix)) continue;
    const setting = key.slice(oldPrefix.length);
    if (!/^(?:TOOL_GATEWAY_|NOTEBOOKLM_|(?:OKF|MEMORY|API_ORACLE|UNIFI)_MCP_|REPOS_ROOT$)/.test(setting)) continue;
    const name = `AI_SHED_${setting}`;
    if (env[name] !== undefined) continue;
    if (out === env) out = { ...env };
    Object.defineProperty(out, name, { enumerable: true, get: () => env[name] ?? env[key] });
  }
  return out;
}
