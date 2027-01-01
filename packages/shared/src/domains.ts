/** Workerに割り当てる独自ドメイン */
import { ApiError, api } from "./cloudflare.ts";
import { deleteIfExists } from "./provision.ts";
import type { Account } from "./types.ts";

interface Domain {
  id: string;
  hostname: string;
  service: string;
  enabled?: boolean;
}

const domainsPath = (account: Account) => `/accounts/${account.ACCOUNT_ID}/workers/domains`;

async function findDomains(account: Account, worker: string) {
  const domains = await api<Domain[]>(account, "GET", `${domainsPath(account)}?service=${worker}`);
  return domains.filter((it) => it.service === worker && it.enabled !== false);
}

export async function listHostnames(account: Account, worker: string) {
  return (await findDomains(account, worker)).map((it) => it.hostname).sort();
}

/** DNSレコードと証明書は、Cloudflareが作成する。ほかのWorkerが使っているドメインは、割り当てずにエラーにする */
export async function attachDomain(account: Account, worker: string, hostname: string) {
  try {
    await api(account, "PUT", domainsPath(account), { hostname, service: worker });
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      throw new ApiError(`${hostname}は、ほかのWorkerかDNSレコードで使われています`, e.status, []);
    }
    throw e;
  }
}

/** @returns 割り当てを解除したドメイン */
export async function detachAllDomains(account: Account, worker: string) {
  const domains = await findDomains(account, worker);
  for (const { id } of domains) {
    await deleteIfExists(account, `${domainsPath(account)}/${id}`);
  }
  return domains.map((it) => it.hostname);
}

/** 割り当てられていなければ何もしない */
export async function detachDomain(account: Account, worker: string, hostname: string) {
  const domain = (await findDomains(account, worker)).find((it) => it.hostname === hostname);
  if (domain) {
    await deleteIfExists(account, `${domainsPath(account)}/${domain.id}`);
  }
}
