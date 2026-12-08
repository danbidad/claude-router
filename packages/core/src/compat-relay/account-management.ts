import { existsSync } from "node:fs";
import type {
  CompatAccountAdminOverview,
  CompatAccountQuotaProbeRequest,
  CompatAccountToggleRequest,
  CompatAccountUpsertRequest
} from "@ccr/core/contracts/app";
import { AccountRegistry, setCompatAccountEnabled as writeAccountEnabled, upsertCompatAccount as writeAccount } from "./account-registry";
import { createCompatRelayService, type CompatRelayService } from "./relay-service";
import type { CompatQuotaObservation } from "./types";

async function withAccountService<T>(action: (service: CompatRelayService, accountsFile: string) => Promise<T>): Promise<T> {
  const { accountsFile } = new AccountRegistry();
  // The serving gateway owns the routing store. Admin reads and explicit probes
  // use a snapshot so they cannot overwrite active affinity and quota state.
  const service = createCompatRelayService({ accountsFile, readOnlyRoutingStore: true });
  try {
    return await action(service, accountsFile);
  } finally {
    await service.close();
  }
}

async function overview(service: CompatRelayService, accountsFile: string): Promise<CompatAccountAdminOverview> {
  return { accountsFile, exists: existsSync(accountsFile), accounts: await service.getAccountSnapshots() };
}

export function getCompatAccounts(): Promise<CompatAccountAdminOverview> {
  return withAccountService(overview);
}

export async function upsertCompatAccount(request: CompatAccountUpsertRequest): Promise<CompatAccountAdminOverview> {
  validateAccountKey(request);
  if (typeof request.home !== "string" || !request.home.trim() ||
      (request.enabled !== undefined && typeof request.enabled !== "boolean")) {
    throw new Error("Invalid compatibility account home or enabled state.");
  }
  return withAccountService(async (service, path) => {
    await writeAccount({ provider: request.provider, name: request.name, home: request.home, cliEnabled: request.enabled }, path);
    return overview(service, path);
  });
}

export async function setCompatAccountEnabled(request: CompatAccountToggleRequest): Promise<CompatAccountAdminOverview> {
  validateAccountKey(request);
  if (typeof request.enabled !== "boolean") throw new Error("Invalid compatibility account enabled state.");
  return withAccountService(async (service, path) => {
    await writeAccountEnabled(request.provider, request.name, request.enabled, path);
    return overview(service, path);
  });
}

export async function probeCompatAccountQuota(
  request: CompatAccountQuotaProbeRequest
): Promise<CompatAccountAdminOverview & { quotas: CompatQuotaObservation[] }> {
  validateAccountKey(request);
  return withAccountService(async (service, path) => {
    const quotas = await service.probeAccountQuota(request.provider, request.name);
    return { ...await overview(service, path), quotas };
  });
}

function validateAccountKey(request: CompatAccountQuotaProbeRequest): void {
  if (!request || (request.provider !== "agy" && request.provider !== "codex") ||
      typeof request.name !== "string" || !/^[a-z0-9][a-z0-9._+@-]*$/i.test(request.name)) {
    throw new Error("Invalid compatibility account provider or name.");
  }
}
