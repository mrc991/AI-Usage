import { createAccountStore } from "../../services/account-store";
import type { AccountRegistry, AntigravityAccountProfile } from "./types";

const store = createAccountStore<AntigravityAccountProfile>({
  registryKey: "ai_usage_antigravity_account_registry_v1",
  secretPrefix: "ai_usage_antigravity_profile",
  createProfile: ({ id, name, now }) => ({
    id,
    name: name || "Antigravity",
    email: null,
    accountId: null,
    projectId: null,
    planLabel: null,
    createdAt: now,
    updatedAt: now,
  }),
});

export function ensureAccountMigration(): AccountRegistry {
  return store.ensure() as AccountRegistry;
}

export function getAccountRegistry(): AccountRegistry {
  return store.registry() as AccountRegistry;
}

export function listAccounts(): AntigravityAccountProfile[] {
  return store.list();
}

export function resolveProfile(
  profileId?: string | null,
): AntigravityAccountProfile | null {
  return store.resolve(profileId);
}

export function createAccount(name = ""): AntigravityAccountProfile {
  return store.create(name);
}

export function updateProfileInfo(
  profileId: string,
  patch: Partial<
    Pick<
      AntigravityAccountProfile,
      "name" | "email" | "accountId" | "projectId" | "planLabel"
    >
  >,
): AntigravityAccountProfile | null {
  let updated: AntigravityAccountProfile | null = null;
  store.update(profileId, (a) => {
    const nextName =
      patch.name?.trim() || patch.email?.trim() || a.email || a.name;
    updated = {
      ...a,
      name: nextName,
      email: patch.email !== undefined ? patch.email : a.email,
      accountId: patch.accountId ?? a.accountId,
      projectId: patch.projectId ?? a.projectId,
      planLabel: patch.planLabel === undefined ? a.planLabel : patch.planLabel,
      updatedAt: new Date().toISOString(),
    };
    return updated;
  });
  return updated;
}

export function updateProfileIdentity(
  profileId: string,
  patch: { name: string },
): AntigravityAccountProfile {
  const saved = updateProfileInfo(profileId, { name: patch.name });
  if (!saved) throw new Error("未找到指定 Antigravity 账号");
  return saved;
}

export function deleteAccount(profileId: string) {
  // 同时清理桥接凭据与旧版本遗留的 OAuth Keychain 键。
  return store.remove(profileId, [
    "endpoint_url",
    "bearer_token",
    "access_token",
    "refresh_token",
    "id_token",
    "expires_at",
  ]);
}

export function getProfileEndpointUrl(
  profileId?: string | null,
): string | null {
  const p = resolveProfile(profileId);
  if (!p) return null;
  const raw = store.getSecret(p.id, "endpoint_url")?.trim() || "";
  return /^https?:\/\//i.test(raw) ? raw : null;
}

export function getProfileBearerToken(
  profileId?: string | null,
): string | null {
  const p = resolveProfile(profileId);
  if (!p) return null;
  const raw = store.getSecret(p.id, "bearer_token")?.trim() || "";
  return raw || null;
}

/** 供通用注册表判断账号是否已配置快照地址；绝不复用旧版 Google OAuth token。 */
export function getProfileAccessToken(
  profileId?: string | null,
): string | null {
  return getProfileEndpointUrl(profileId);
}

export function saveProfileCredentials(
  profileId: string,
  value: {
    endpointUrl: string;
    bearerToken?: string | null;
    name?: string | null;
    email?: string | null;
    planLabel?: string | null;
  },
): boolean {
  const p = resolveProfile(profileId);
  if (!p) return false;
  return store.setSecrets(
    p.id,
    {
      endpoint_url: value.endpointUrl,
      bearer_token: value.bearerToken ?? undefined,
    },
    value.name != null || value.email != null || value.planLabel != null
      ? (account) => ({
          ...account,
          email: value.email !== undefined ? value.email : account.email,
          planLabel: value.planLabel ?? account.planLabel,
          name:
            value.name?.trim() ||
            value.email?.trim() ||
            account.email ||
            account.name,
          updatedAt: new Date().toISOString(),
        })
      : undefined,
  );
}
