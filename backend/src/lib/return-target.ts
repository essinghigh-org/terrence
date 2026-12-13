/**
 * Backend counterpart to the SPA return-target contract.
 *
 * Only same-origin /app destinations are accepted. Invalid values return
 * undefined so SSO entry points can reject them instead of silently choosing a
 * different target.
 */
export function resolveSsoReturnTarget(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\/app(?:[/?#]|$)/.test(value) || /[\r\n\t]/.test(value)) return undefined;
  // Use the browser's pathname rules, including encoded dot segments. Leave the
  // query and fragment opaque so filters never influence path validation.
  const path = value.split(/[?#]/, 1)[0];
  return new URL(value, "https://terrence.invalid").pathname === path ? value : undefined;
}
