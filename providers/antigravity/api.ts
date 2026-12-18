import {
  assertCurrentAccountWork,
  captureAccountWork,
} from "../../services/account-work-guard";
import { writeLog } from "../../services/logger";
import { fetch, Response } from "scripting";
import {
  getProfileBearerToken,
  getProfileEndpointUrl,
  resolveProfile,
  updateProfileInfo,
} from "./accounts";
import { displayAntigravityPlanLabel } from "./plan-label";
import { quotaSummaryWindows } from "./normalize";
import {
  asObject,
  extractAccountSelectorFromUrl,
  parseAgyUsagePayload,
  type ParsedAgyUsagePayload,
} from "./parsing";
import type { UsageErrorCode, UsageResult, UsageSnapshot } from "./types";

const CACHE_KEY = "ai_usage_antigravity_cache_v1";
const MIN_LIVE_INTERVAL_MS = 3 * 60_000;
// agy usage --json 冷查询通常需要数秒至十余秒，给足超时时间以匹配本机 CLI 耗时。
const BRIDGE_TIMEOUT_SECONDS = 50;
const MAGPIE_QUOTAS_PATH = "/v1/magpie/quotas";
const MAGPIE_QUOTAS_REFRESH_PATH = "/v1/magpie/quotas/refresh";
const MAGPIE_AGY_PROVIDER = "agy-tui";

type BridgeError = Error & { status?: number; code?: UsageErrorCode };

function bridgeError(
  message: string,
  options?: { status?: number; code?: UsageErrorCode },
): BridgeError {
  const error = new Error(message) as BridgeError;
  error.status = options?.status;
  error.code = options?.code;
  return error;
}

function cacheKey(profileId: string): string {
  return `${CACHE_KEY}_${profileId}`;
}

function readCache(profileId?: string | null): UsageSnapshot | null {
  const profile = resolveProfile(profileId);
  if (!profile) return null;
  try {
    const value = Storage.get<UsageSnapshot>(cacheKey(profile.id));
    if (!value || typeof value !== "object") return null;
    if (typeof value.fetchedAt !== "string" || !value.fetchedAt) return null;
    if (!Array.isArray(value.windows)) return null;
    const windows = quotaSummaryWindows(
      value.windows
        .filter((window) => Boolean(window) && typeof window === "object")
        .map((window) => ({ ...window })),
    );
    if (!windows.length) return null;
    return {
      windows,
      planType: typeof value.planType === "string" ? value.planType : null,
      planLabel: typeof value.planLabel === "string" ? value.planLabel : null,
      projectId:
        typeof value.projectId === "string" ? value.projectId : null,
      fetchedAt: value.fetchedAt,
      source: "cache",
    };
  } catch {
    return null;
  }
}

export function writeUsageCache(
  profileId: string,
  value: UsageSnapshot,
): boolean {
  try {
    return Storage.set(cacheKey(profileId), { ...value, source: "cache" });
  } catch {
    return false;
  }
}

export const getCachedUsage = (profileId?: string | null) =>
  readCache(profileId);

export function clearUsageCache(profileId?: string | null): void {
  const profile = resolveProfile(profileId);
  if (!profile) return;
  try {
    Storage.remove(cacheKey(profile.id));
  } catch {
    /* ignore */
  }
}

function recent(cache: UsageSnapshot | null): boolean {
  if (!cache?.fetchedAt) return false;
  const time = new Date(cache.fetchedAt).getTime();
  return Number.isFinite(time) && Date.now() - time < MIN_LIVE_INTERVAL_MS;
}

function normalizedPathname(pathname: string): string {
  return pathname.replace(/\/+$/, "");
}

export function isMagpieQuotasEndpoint(endpointUrl: string): boolean {
  try {
    const url = new URL(endpointUrl);
    const pathname = normalizedPathname(url.pathname);
    return (
      pathname === MAGPIE_QUOTAS_PATH ||
      pathname === MAGPIE_QUOTAS_REFRESH_PATH
    );
  } catch {
    return false;
  }
}

export function buildMagpieRefreshUrl(
  endpointUrl: string,
  accountSelector?: string | null,
): string | null {
  try {
    const url = new URL(endpointUrl);
    const pathname = normalizedPathname(url.pathname);
    if (
      pathname !== MAGPIE_QUOTAS_PATH &&
      pathname !== MAGPIE_QUOTAS_REFRESH_PATH
    ) {
      return null;
    }
    const selector =
      accountSelector !== undefined
        ? accountSelector
        : extractAccountSelectorFromUrl(endpointUrl);
    url.pathname = MAGPIE_QUOTAS_REFRESH_PATH;
    url.searchParams.set("provider", MAGPIE_AGY_PROVIDER);
    if (selector && selector.trim()) {
      url.searchParams.set("user", selector.trim());
    }
    // 清除前端筛选用 hash，避免部分 HTTP 客户端把 fragment 发给服务端。
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function buildMagpieGetUrl(endpointUrl: string): string {
  try {
    const url = new URL(endpointUrl);
    const pathname = normalizedPathname(url.pathname);
    if (
      pathname === MAGPIE_QUOTAS_PATH ||
      pathname === MAGPIE_QUOTAS_REFRESH_PATH
    ) {
      url.pathname = MAGPIE_QUOTAS_PATH;
    }
    // 清除前端筛选用 hash，避免部分 HTTP 客户端把 fragment 发给服务端。
    url.hash = "";
    return url.toString();
  } catch {
    return endpointUrl;
  }
}

function formatRequestTarget(endpointUrl: string): string {
  try {
    const url = new URL(endpointUrl);
    return url.host || "未知地址";
  } catch {
    return "未知地址";
  }
}

function buildHeaders(bearerToken: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  return headers;
}

async function parseJsonBody(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function extractBodyMessage(body: unknown): string | null {
  const obj = asObject(body);
  if (!obj) return null;
  for (const key of ["error", "message", "detail"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function httpResponseError(
  status: number,
  body: unknown,
  target: string,
): BridgeError {
  const detail = extractBodyMessage(body);
  if (status === 401 || status === 403) {
    const base = `Magpie 网关（${target}）鉴权失败，请检查网关密钥是否正确`;
    return bridgeError(detail ? `${base}：${detail}` : base, {
      status,
      code: "unauthorized",
    });
  }
  if (status === 429) {
    return bridgeError(
      detail
        ? `Magpie 网关（${target}）请求过于频繁：${detail}`
        : `Magpie 网关（${target}）请求过于频繁，请稍后重试`,
      {
        status,
        code: "rate_limited",
      },
    );
  }
  return bridgeError(
    detail
      ? `Magpie 网关（${target}）返回错误 HTTP ${status}：${detail}`
      : `Magpie 网关（${target}）返回错误 HTTP ${status}`,
    { status, code: "http_error" },
  );
}

async function sendBridgeRequest(
  url: string,
  method: "GET" | "POST",
  bearerToken: string | null,
  target: string,
  debugLabel: string,
): Promise<Response> {
  try {
    return await fetch(url, {
      method,
      headers: buildHeaders(bearerToken),
      timeout: BRIDGE_TIMEOUT_SECONDS,
      debugLabel,
    });
  } catch (error) {
    const reason =
      error instanceof Error && error.message ? `：${error.message}` : "";
    throw bridgeError(
      `无法连接 Magpie 网关（${target}），请检查 Tailscale 连通性与 Magpie 局域网共享状态${reason}`,
      { code: "network_error" },
    );
  }
}

async function requestBridgeSnapshot(
  endpointUrl: string,
  bearerToken: string | null,
  profileId?: string | null,
): Promise<ParsedAgyUsagePayload> {
  const accountSelector = extractAccountSelectorFromUrl(endpointUrl);
  const target = formatRequestTarget(endpointUrl);
  const refreshUrl = buildMagpieRefreshUrl(endpointUrl, accountSelector);

  let response: Response;
  if (refreshUrl) {
    response = await sendBridgeRequest(
      refreshUrl,
      "POST",
      bearerToken,
      target,
      "AntigravityMagpieGatewayRefresh",
    );
    if (
      response.status === 403 ||
      response.status === 404 ||
      response.status === 405
    ) {
      if (response.status === 403) {
        writeLog({
          level: "warning",
          source: "app",
          category: "refresh",
          event: "antigravity_magpie_refresh_readonly_fallback",
          provider: "antigravity",
          accountId: profileId ?? undefined,
          status: 403,
          message: `Magpie 网关（${target}）当前密钥可能为只读，无法触发电脑端实时刷新，已自动回退读取 Magpie 缓存`,
        });
      }
      response = await sendBridgeRequest(
        buildMagpieGetUrl(endpointUrl),
        "GET",
        bearerToken,
        target,
        "AntigravityMagpieGateway",
      );
    }
  } else {
    response = await sendBridgeRequest(
      buildMagpieGetUrl(endpointUrl),
      "GET",
      bearerToken,
      target,
      "AntigravityMagpieGateway",
    );
  }

  const body = await parseJsonBody(response);
  if (!response.ok) {
    throw httpResponseError(response.status, body, target);
  }

  if (body == null) {
    throw bridgeError("快照服务返回的不是合法 JSON", {
      status: response.status,
      code: "invalid_json",
    });
  }

  try {
    return parseAgyUsagePayload(body, { accountSelector });
  } catch (error) {
    throw bridgeError(
      error instanceof Error ? error.message : "Magpie / agy 快照解析失败",
      { status: response.status, code: "invalid_json" },
    );
  }
}

export type BridgeVerificationResult =
  | { ok: true; parsed: ParsedAgyUsagePayload }
  | { ok: false; code: UsageErrorCode; message: string; status?: number };

export async function verifyBridgeConnection(
  endpointUrl: string,
  bearerToken: string | null,
): Promise<BridgeVerificationResult> {
  try {
    const parsed = await requestBridgeSnapshot(endpointUrl, bearerToken);
    return { ok: true, parsed };
  } catch (error) {
    const err = error as BridgeError;
    return {
      ok: false,
      code: err.code || "unknown",
      message:
        err instanceof Error ? err.message : "无法验证 agy 快照服务地址",
      status: err.status,
    };
  }
}

function failure(error: unknown, cache: UsageSnapshot | null): UsageResult {
  const err = error as BridgeError;
  const status = err.status;
  const code: UsageErrorCode =
    err.code ||
    (status === 401 || status === 403
      ? "unauthorized"
      : status === 429
        ? "rate_limited"
        : status
          ? "http_error"
          : "network_error");
  return {
    ok: false,
    error: {
      code,
      message:
        err instanceof Error ? err.message : "Antigravity 快照刷新失败",
      status,
    },
    cache,
  };
}

export async function fetchUsage(options?: {
  force?: boolean;
  profileId?: string | null;
}): Promise<UsageResult> {
  const profile = resolveProfile(options?.profileId);
  if (!profile) {
    return {
      ok: false,
      error: { code: "missing_token", message: "未找到指定账号" },
      cache: null,
    };
  }
  const currentWork = captureAccountWork("antigravity", profile.id);
  const cache = readCache(profile.id);
  if (!options?.force && recent(cache)) return { ok: true, snapshot: cache! };

  const endpointUrl = getProfileEndpointUrl(profile.id);
  if (!endpointUrl) {
    return {
      ok: false,
      error: {
        code: "missing_token",
        message: `账号“${profile.name}”尚未配置个人 agy 快照地址`,
      },
      cache,
    };
  }
  const bearerToken = getProfileBearerToken(profile.id);

  try {
    const parsed = await requestBridgeSnapshot(
      endpointUrl,
      bearerToken,
      profile.id,
    );
    assertCurrentAccountWork(
      currentWork,
      getProfileEndpointUrl(profile.id) === endpointUrl,
    );

    const planLabel =
      parsed.planLabel || displayAntigravityPlanLabel(profile.planLabel);
    const email =
      parsed.accountLabel && parsed.accountLabel.includes("@")
        ? parsed.accountLabel
        : undefined;
    const name =
      parsed.accountLabel && !email ? parsed.accountLabel : undefined;
    if (planLabel !== profile.planLabel || email || name) {
      updateProfileInfo(profile.id, {
        ...(planLabel !== profile.planLabel ? { planLabel } : {}),
        ...(email ? { email } : {}),
        ...(name ? { name } : {}),
      });
    }

    const snapshot: UsageSnapshot = {
      windows: parsed.windows,
      planType: planLabel,
      planLabel,
      projectId: null,
      fetchedAt: parsed.fetchedAt,
      source: "live",
    };
    const storageAccepted = writeUsageCache(profile.id, snapshot);
    return { ok: true, snapshot, storageAccepted };
  } catch (error) {
    return failure(error, cache);
  }
}
