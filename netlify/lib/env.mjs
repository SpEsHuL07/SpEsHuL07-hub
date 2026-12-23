/**
 * Reads an environment variable in Netlify Functions v2 runtime,
 * falling back to process.env for local scripts or tests.
 */
export function getEnv(name) {
  const netlifyVal = globalThis.Netlify?.env?.get?.(name);
  if (typeof netlifyVal === "string" && netlifyVal.length > 0) {
    return netlifyVal.trim();
  }
  const procVal = globalThis.process?.env?.[name];
  if (typeof procVal === "string" && procVal.length > 0) {
    return procVal.trim();
  }
  return "";
}
