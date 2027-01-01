/** サービスがnexusに要求する権限を比較する */
import type { Permission, UpdaterEnv } from "hiyocord-shared/types";

/** nexusに登録されている権限。利用者が同意済みのもの */
export async function readGranted(env: UpdaterEnv, service: string) {
  const manifest = await env.KV.get<{ permissions?: Permission[] }>(`manifest:${service}`, "json");
  return manifest?.permissions ?? [];
}

/** @returns requestedのうち、grantedに含まれない権限 */
export function findAdded(granted: Permission[], requested: Permission[]): Permission[] {
  if (granted.some((it) => it.type === "DISCORD_BOT")) {
    return [];
  }
  const allowed = new Set(granted.flatMap(toOperations));
  return requested.flatMap((permission): Permission[] => {
    if (permission.type === "DISCORD_BOT") {
      return [permission];
    }
    const scopes = Object.entries(permission.scopes)
      .map(([path, methods]) => [path, methods.filter((method) => !allowed.has(`${method} ${path}`))] as const)
      .filter(([, methods]) => methods.length > 0);
    return scopes.length > 0 ? [{ type: permission.type, scopes: Object.fromEntries(scopes) }] : [];
  });
}

const toOperations = (permission: Permission) =>
  permission.type === "DISCORD_BOT"
    ? []
    : Object.entries(permission.scopes).flatMap(([path, methods]) => methods.map((method) => `${method} ${path}`));
