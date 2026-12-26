import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import {
  balanceToneFromRemaining,
  hashAccountKey,
  isWrapperLaunch,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";

const rpcTimeoutMs = 15_000;
const maxStdoutBytes = 1024 * 1024;
const copilotBinary = "copilot";

const inputSchema = z
  .object({
    login: z.string().min(1),
    host: z.string().min(1),
    command: z.string().min(1).optional(),
    copilotHome: z.string().min(1).optional(),
  })
  .strict();

const optionalNumber = z.number().finite().nullable().optional();

const authStatusSchema = z
  .object({
    isAuthenticated: z.boolean(),
    authType: z.string().optional(),
    host: z.string().optional(),
    login: z.string().optional(),
    statusMessage: z.string().optional(),
  })
  .passthrough();

const quotaSnapshotSchema = z
  .object({
    isUnlimitedEntitlement: z.boolean().optional(),
    entitlementRequests: optionalNumber,
    usedRequests: optionalNumber,
    usageAllowedWithExhaustedQuota: z.boolean().optional(),
    overage: optionalNumber,
    overageAllowedWithExhaustedQuota: z.boolean().optional(),
    remainingPercentage: optionalNumber,
    resetDate: z.string().nullish(),
    hasQuota: z.boolean().optional(),
    tokenBasedBilling: z.boolean().optional(),
  })
  .passthrough();

const quotaResponseSchema = z
  .object({
    quotaSnapshots: z.record(z.string(), quotaSnapshotSchema),
  })
  .passthrough();

const rpcResponseSchema = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.number().optional(),
        message: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

type AuthStatus = z.infer<typeof authStatusSchema>;
type QuotaSnapshot = z.infer<typeof quotaSnapshotSchema>;
type QuotaResponse = z.infer<typeof quotaResponseSchema>;

class CopilotCliError extends Error {
  readonly code: "not_found" | "unauthenticated" | "timeout" | "protocol" | "rpc";

  constructor(
    code: "not_found" | "unauthenticated" | "timeout" | "protocol" | "rpc",
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

function normalizeHost(host: string | undefined): string {
  const raw = (host ?? "https://github.com").trim();
  if (!raw) return "https://github.com";
  return raw.replace(/\/+$/, "");
}

function resolveCommand(scope: UsageScope): string {
  const launch = scope.launch;
  if (
    launch &&
    launch.command &&
    !isWrapperLaunch({ launch, expectedBinary: copilotBinary })
  ) {
    return launch.command;
  }
  return copilotBinary;
}

function resolveCopilotHome(scope: UsageScope): string | undefined {
  if (scope.kind === "session") {
    return scope.env.COPILOT_HOME || scope.launch?.env.COPILOT_HOME || undefined;
  }
  return scope.launch?.env.COPILOT_HOME || undefined;
}

function buildChildEnv(copilotHome?: string): NodeJS.ProcessEnv {
  if (!copilotHome) return { ...process.env };
  return { ...process.env, COPILOT_HOME: copilotHome };
}

async function queryCopilotCli(options: {
  command?: string;
  copilotHome?: string;
}): Promise<{ auth: AuthStatus; quota: QuotaResponse }> {
  const command = options.command ?? copilotBinary;
  const child = spawnProcess(command, ["--headless", "--stdio", "--no-auto-update"], {
    stdio: "pipe",
    env: buildChildEnv(options.copilotHome),
  });

  let stdoutBuffer = Buffer.alloc(0);
  let nextId = 1;
  let closed = false;
  let fatalError: Error | null = null;

  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  const failAll = (error: Error) => {
    if (!fatalError) fatalError = error;
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
  };

  const timer = setTimeout(() => {
    failAll(
      new CopilotCliError(
        "timeout",
        "GitHub Copilot CLI timed out while fetching usage. Try refreshing again.",
      ),
    );
    void terminateProcess(child);
  }, rpcTimeoutMs);

  child.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") {
      failAll(
        new CopilotCliError(
          "not_found",
          "GitHub Copilot CLI (copilot) was not found. Install Copilot CLI and run copilot login.",
        ),
      );
      return;
    }
    failAll(
      new CopilotCliError(
        "rpc",
        "Failed to start GitHub Copilot CLI. Check that copilot is installed and executable.",
      ),
    );
  });

  child.on("close", (code, signal) => {
    closed = true;
    if (pending.size > 0) {
      failAll(
        new CopilotCliError(
          "rpc",
          `GitHub Copilot CLI exited before returning usage (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
        ),
      );
    }
  });

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
    if (stdoutBuffer.length > maxStdoutBytes) {
      failAll(
        new CopilotCliError(
          "protocol",
          "GitHub Copilot CLI returned an unexpectedly large response.",
        ),
      );
      void terminateProcess(child);
      return;
    }

    while (true) {
      const headerEnd = stdoutBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = stdoutBuffer.subarray(0, headerEnd).toString("ascii");
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lengthMatch) {
        failAll(
          new CopilotCliError(
            "protocol",
            "GitHub Copilot CLI returned an unrecognized JSON-RPC frame.",
          ),
        );
        void terminateProcess(child);
        return;
      }
      const bodyLength = Number(lengthMatch[1]);
      const bodyStart = headerEnd + 4;
      if (stdoutBuffer.length < bodyStart + bodyLength) break;

      const bodyText = stdoutBuffer.subarray(bodyStart, bodyStart + bodyLength).toString("utf8");
      stdoutBuffer = stdoutBuffer.subarray(bodyStart + bodyLength);

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(bodyText);
      } catch {
        continue;
      }
      const parsed = rpcResponseSchema.safeParse(parsedJson);
      if (!parsed.success || typeof parsed.data.id !== "number") continue;

      const waiter = pending.get(parsed.data.id);
      if (!waiter) continue;
      pending.delete(parsed.data.id);

      if (parsed.data.error) {
        const msg = parsed.data.error.message ?? "RPC request failed";
        if (/not authenticated|unauthorized|401|login/i.test(msg)) {
          waiter.reject(
            new CopilotCliError(
              "unauthenticated",
              "GitHub Copilot CLI is not authenticated. Run copilot login, then refresh usage.",
            ),
          );
        } else {
          waiter.reject(
            new CopilotCliError("rpc", `GitHub Copilot CLI usage request failed: ${msg}`),
          );
        }
      } else {
        waiter.resolve(parsed.data.result);
      }
    }
  });

  // Drain stderr so the child process cannot block on a full pipe.
  child.stderr.resume();

  const callRpc = <T>(method: string, schema: z.ZodType<T>): Promise<T> => {
    if (fatalError) return Promise.reject(fatalError);
    if (closed) {
      return Promise.reject(
        new CopilotCliError("rpc", "GitHub Copilot CLI closed unexpectedly."),
      );
    }
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: {} });
    const frame = `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`;

    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: (value) => {
          const parsed = schema.safeParse(value);
          if (!parsed.success) {
            reject(
              new CopilotCliError(
                "protocol",
                `GitHub Copilot CLI returned an unrecognized ${method} response.`,
              ),
            );
            return;
          }
          resolve(parsed.data);
        },
        reject,
      });

      child.stdin.write(frame, (err) => {
        if (err) {
          pending.delete(id);
          reject(
            new CopilotCliError("rpc", "Failed to send request to GitHub Copilot CLI."),
          );
        }
      });
    });
  };

  try {
    const auth = await callRpc("auth.getStatus", authStatusSchema);
    if (!auth.isAuthenticated || !auth.login) {
      throw new CopilotCliError(
        "unauthenticated",
        "GitHub Copilot CLI is not authenticated. Run copilot login, then refresh usage.",
      );
    }
    const quota = await callRpc("account.getQuota", quotaResponseSchema);
    return { auth, quota };
  } finally {
    clearTimeout(timer);
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
    await terminateProcess(child);
  }
}

function usableIsoDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function quotaMeta(
  key: string,
  snapshot: QuotaSnapshot,
): { label: string; shortLabel: string; unit: UsageBalance["unit"] } {
  if (key === "chat") {
    return snapshot.tokenBasedBilling
      ? { label: "AI credits", shortLabel: "AIC", unit: "credits" }
      : { label: "Chat", shortLabel: "chat", unit: "requests" };
  }
  if (key === "completions") {
    return { label: "Code completions", shortLabel: "comp", unit: "requests" };
  }
  if (key === "premium_interactions") {
    return { label: "Premium requests", shortLabel: "prem", unit: "requests" };
  }
  return {
    label: key.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()),
    shortLabel: key.slice(0, 4),
    unit: snapshot.tokenBasedBilling ? "credits" : "requests",
  };
}

function hasNoIncludedQuota(snapshot: QuotaSnapshot): boolean {
  if (snapshot.hasQuota !== false) return false;
  const hasEntitlement =
    snapshot.entitlementRequests !== undefined &&
    snapshot.entitlementRequests !== null &&
    snapshot.entitlementRequests > 0;
  const hasUsage =
    snapshot.usedRequests !== undefined &&
    snapshot.usedRequests !== null &&
    snapshot.usedRequests > 0;
  const hasRemaining =
    snapshot.remainingPercentage !== undefined &&
    snapshot.remainingPercentage !== null &&
    snapshot.remainingPercentage > 0;
  return !hasEntitlement && !hasUsage && !hasRemaining;
}

function roundPct(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 100) / 100;
}

function pickPrimaryQuotaKey(snapshots: Record<string, QuotaSnapshot>): string | undefined {
  const isTokenBased = Object.values(snapshots).some((s) => s.tokenBasedBilling === true);
  const preferredOrder = isTokenBased
    ? ["chat", "premium_interactions", "completions"]
    : ["premium_interactions", "chat", "completions"];

  for (const key of preferredOrder) {
    const snapshot = snapshots[key];
    if (
      snapshot &&
      !hasNoIncludedQuota(snapshot) &&
      snapshot.isUnlimitedEntitlement !== true
    ) {
      return key;
    }
  }
  return Object.entries(snapshots).find(
    ([, snapshot]) =>
      !hasNoIncludedQuota(snapshot) && snapshot.isUnlimitedEntitlement !== true,
  )?.[0];
}

export function createReport(data: QuotaResponse): UsageReport {
  const windows: UsageWindow[] = [];
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];

  const isTokenBased = Object.values(data.quotaSnapshots).some(
    (snapshot) => snapshot.tokenBasedBilling === true,
  );
  const primaryKey = pickPrimaryQuotaKey(data.quotaSnapshots);

  for (const [key, snapshot] of Object.entries(data.quotaSnapshots)) {
    const meta = quotaMeta(key, snapshot);
    const resetAt = usableIsoDate(snapshot.resetDate);

    if (snapshot.overage !== undefined && snapshot.overage !== null && snapshot.overage > 0) {
      balances.push({
        id: `${key}-overage`,
        label: `${meta.label} overage`,
        shortLabel: meta.unit === "credits" ? "cr" : "req",
        used: snapshot.overage,
        unit: meta.unit,
        tone: "danger",
      });
    }
    if (snapshot.overageAllowedWithExhaustedQuota === true) {
      details.push({
        id: `${key}-overage-enabled`,
        label: `${meta.label} additional usage`,
        value: "Enabled",
      });
    }

    if (snapshot.isUnlimitedEntitlement === true) {
      details.push({ id: key, label: meta.label, value: "Unlimited" });
      continue;
    }
    if (hasNoIncludedQuota(snapshot)) {
      details.push({ id: key, label: meta.label, value: "No included quota" });
      continue;
    }

    const limit = snapshot.entitlementRequests ?? undefined;
    const used =
      snapshot.usedRequests ??
      (limit !== undefined && snapshot.remainingPercentage != null
        ? Math.max(0, limit * (1 - snapshot.remainingPercentage / 100))
        : undefined);
    const remaining =
      limit !== undefined && used !== undefined
        ? Math.max(0, limit - used)
        : limit !== undefined && snapshot.remainingPercentage != null
          ? (limit * snapshot.remainingPercentage) / 100
          : undefined;
    const usedPct =
      snapshot.remainingPercentage != null
        ? roundPct(100 - snapshot.remainingPercentage)
        : limit !== undefined && limit > 0 && used !== undefined
          ? roundPct((used / limit) * 100)
          : undefined;

    if (usedPct !== undefined) {
      windows.push(
        windowFromUsedPct({
          id: key,
          label: meta.label,
          shortLabel: meta.shortLabel,
          summary: key === primaryKey,
          utilizationPct: usedPct,
          ...(resetAt ? { resetsAt: resetAt } : {}),
        }),
      );
    }

    if (limit === undefined && remaining === undefined && used === undefined) continue;

    balances.push({
      id: key,
      label: meta.label,
      shortLabel: meta.shortLabel,
      ...(used !== undefined ? { used } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(limit !== undefined ? { limit } : {}),
      unit: meta.unit,
      ...(resetAt ? { resetsAt: resetAt } : {}),
      tone:
        usedPct !== undefined
          ? toneFromUsedPct(usedPct)
          : balanceToneFromRemaining(remaining),
    });
  }

  return {
    status: "available",
    planLabel: isTokenBased ? "GitHub Copilot (AI Credits)" : "GitHub Copilot",
    windows,
    balances,
    ...(details.length > 0 ? { details } : {}),
  };
}

export function copilotUsageRegistration(): UsageSourceRegistration {
  return {
    id: "copilot-usage",
    label: "Copilot Usage",
    icon: "icon.svg",
    provider: "copilot",
    providers: ["copilot"],
    locatorEnvKeys: ["COPILOT_HOME"],
    input: inputSchema,
    async discover(scope): Promise<UsageAccount[]> {
      if (scope.kind === "session") {
        if (scope.offline || scope.provider !== "copilot") return [];
      }

      const command = resolveCommand(scope);
      const copilotHome = resolveCopilotHome(scope);
      const { auth, quota } = await queryCopilotCli({ command, copilotHome });
      const login = auth.login!;
      const host = normalizeHost(auth.host);

      return [
        {
          key: hashAccountKey(`github-copilot:${host}:${login}`),
          label: login,
          harness: "GitHub Copilot",
          provider: "copilot",
          input: {
            login,
            host,
            ...(command !== copilotBinary ? { command } : {}),
            ...(copilotHome ? { copilotHome } : {}),
          },
          report: createReport(quota),
        },
      ];
    },
    async fetch(value): Promise<UsageReport> {
      const { login, host, command, copilotHome } = inputSchema.parse(value);
      try {
        const { auth, quota } = await queryCopilotCli({ command, copilotHome });
        const activeHost = normalizeHost(auth.host);
        if (auth.login !== login || activeHost !== host) {
          throw new Error(
            "The active GitHub Copilot CLI account changed after usage discovery. Refresh the Usage list.",
          );
        }
        return createReport(quota);
      } catch (error) {
        if (error instanceof CopilotCliError && error.code === "unauthenticated") {
          return unavailable({
            kind: "rejected",
            status: 401,
            refreshedBy: "copilot login",
          });
        }
        throw error;
      }
    },
  };
}
