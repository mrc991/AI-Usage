import {
  AuthorizationCancelledError,
  AuthorizationInputRejectedError,
  createAuthorizationGuard,
  isAuthorizationCancelledError,
  throwIfAuthorizationCancelled,
  type AuthorizationSignal,
} from "../../services/auth-errors";
import { AuthorizationCheckDeferred } from "../../services/auth-single-check";
import { CredentialPersistenceError } from "../../services/credential-errors";
import { activePendingAuthorization } from "../../services/oauth-pending";
import { listAccounts, saveProfileCredentials } from "./accounts";
import {
  clearUsageCache,
  verifyBridgeConnection,
  writeUsageCache,
} from "./api";
import { parseBridgeConnectionInput } from "./parsing";
import type { UsageSnapshot } from "./types";

const PENDING_STORAGE_KEY = "ai_usage_antigravity_bridge_pending_v1";
const PENDING_TTL_MS = 15 * 60_000;

type PendingAuth = {
  createdAt: number;
  profileId: string;
};

function savePending(value: PendingAuth): void {
  if (!Keychain.set(PENDING_STORAGE_KEY, JSON.stringify(value))) {
    throw new Error("无法保存临时连接状态");
  }
}

function readPending(): PendingAuth | null {
  try {
    const raw = Keychain.get(PENDING_STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PendingAuth>;
    if (
      typeof value.createdAt !== "number" ||
      !Number.isFinite(value.createdAt) ||
      value.createdAt <= 0 ||
      typeof value.profileId !== "string" ||
      !value.profileId
    ) {
      return null;
    }
    return {
      createdAt: value.createdAt,
      profileId: value.profileId,
    };
  } catch {
    return null;
  }
}

function clearPending(): void {
  try {
    Keychain.remove(PENDING_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function clearPendingIfCurrent(pending: PendingAuth): void {
  const current = readPending();
  if (!current) return;
  if (JSON.stringify(current) === JSON.stringify(pending)) clearPending();
}

function accountExists(profileId: string): boolean {
  try {
    return listAccounts().some((account) => account.id === profileId);
  } catch {
    return true;
  }
}

function activePending(): PendingAuth | null {
  const pending = activePendingAuthorization(
    readPending(),
    PENDING_TTL_MS,
    clearPending,
  );
  if (!pending) return null;
  if (accountExists(pending.profileId)) return pending;
  clearPendingIfCurrent(pending);
  return null;
}

function isRetryableVerifyFailure(verified: {
  code: string;
  status?: number;
}): boolean {
  if (
    verified.code === "network_error" ||
    verified.code === "rate_limited" ||
    verified.code === "invalid_json"
  ) {
    return true;
  }
  if (verified.code === "http_error") {
    const status = verified.status;
    return status === 408 || (typeof status === "number" && status >= 500);
  }
  return false;
}

export function hasPendingAuth(): boolean {
  return Boolean(activePending());
}

export function getPendingAuthProfileId(): string | null {
  return activePending()?.profileId || null;
}

export function clearPendingAuth(): void {
  clearPending();
}

/**
 * 个人 agy 快照桥接连接：不打开 Google 授权页，不持有任何 Google OAuth 凭据。
 * 由本机官方 `agy usage --output-format json` 提供只读快照。
 */
export async function startAntigravityLogin(
  profileId: string,
): Promise<string> {
  if (!profileId) throw new Error("未指定要连接的账号");
  if (!accountExists(profileId)) throw new Error("未找到要连接的账号");
  savePending({ createdAt: Date.now(), profileId });
  return "";
}

export async function completeAntigravityLogin(
  input?: string,
  signal?: AuthorizationSignal,
): Promise<void> {
  throwIfAuthorizationCancelled(signal);
  const pending = readPending();
  if (!pending) {
    throw new Error("未找到待完成的 Antigravity 连接，请重新开始");
  }
  const assertCurrent = createAuthorizationGuard(pending, readPending, signal);

  if (Date.now() - pending.createdAt > PENDING_TTL_MS) {
    clearPendingIfCurrent(pending);
    throw new Error("连接会话已超过 15 分钟，请重新开始");
  }
  if (!accountExists(pending.profileId)) {
    clearPendingIfCurrent(pending);
    throw new AuthorizationCancelledError(
      "待连接的 Antigravity 账号已被删除，请重新开始",
    );
  }

  let config;
  try {
    config = parseBridgeConnectionInput(input || "");
  } catch (error) {
    throw new AuthorizationInputRejectedError(
      error instanceof Error ? error.message : "快照服务地址格式无效",
    );
  }

  const assertActive = (): void => {
    assertCurrent();
    if (!accountExists(pending.profileId)) {
      throw new AuthorizationCancelledError(
        "待连接的 Antigravity 账号已被删除，请重新开始",
      );
    }
  };

  try {
    const verified = await verifyBridgeConnection(
      config.endpointUrl,
      config.bearerToken,
    );
    assertActive();

    if (!verified.ok) {
      if (verified.code === "unauthorized") {
        throw new AuthorizationInputRejectedError(
          verified.message || "快照服务鉴权失败，请检查地址与 Bearer Token",
        );
      }
      if (isRetryableVerifyFailure(verified)) {
        throw new AuthorizationCheckDeferred(
          verified.message || "暂时无法连接个人 agy 快照服务，请稍后重试",
        );
      }
      throw new Error(verified.message || "agy 快照服务连接失败");
    }

    const label = verified.parsed.accountLabel;
    const email = label && label.includes("@") ? label : null;
    const displayName = label || config.displayHost;

    const saved = saveProfileCredentials(pending.profileId, {
      endpointUrl: config.endpointUrl,
      bearerToken: config.bearerToken,
      name: displayName,
      email,
      planLabel: verified.parsed.planLabel,
    });
    if (!saved) {
      if (!accountExists(pending.profileId)) {
        clearPendingIfCurrent(pending);
        throw new AuthorizationCancelledError(
          "待连接的 Antigravity 账号已被删除，未保存连接配置",
        );
      }
      throw new CredentialPersistenceError(
        "快照地址已验证，但本机 Keychain 保存失败",
      );
    }
    assertActive();

    clearUsageCache(pending.profileId);
    const initialSnapshot: UsageSnapshot = {
      windows: verified.parsed.windows,
      planType: verified.parsed.planLabel,
      planLabel: verified.parsed.planLabel,
      projectId: null,
      fetchedAt: verified.parsed.fetchedAt,
      source: "live",
    };
    writeUsageCache(pending.profileId, initialSnapshot);
    clearPendingIfCurrent(pending);
  } catch (error) {
    assertCurrent();
    if (!accountExists(pending.profileId)) {
      clearPendingIfCurrent(pending);
      throw new AuthorizationCancelledError(
        "待连接的 Antigravity 账号已被删除，请重新开始",
      );
    }
    if (
      isAuthorizationCancelledError(error) ||
      error instanceof AuthorizationCheckDeferred ||
      error instanceof AuthorizationInputRejectedError
    ) {
      throw error;
    }
    clearPendingIfCurrent(pending);
    throw error;
  }
}
