import { execCommand } from "@getpaseo/plugin/server";
import {
  balanceToneFromRemaining,
  hashAccountKey,
  toneFromUsedPct,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";

const commandTimeoutMs = 10_000;

const inputSchema = z
  .object({
    accountId: z.number().int().positive(),
  })
  .strict();

const optionalNumber = z.number().finite().nullable().optional();

const quotaSnapshotSchema = z
  .object({
    quota_id: z.string().optional(),
    has_quota: z.boolean().optional(),
    unlimited: z.boolean().optional(),
    credits_used: optionalNumber,
    entitlement: optionalNumber,
    quota_remaining: optionalNumber,
    remaining: optionalNumber,
    percent_remaining: optionalNumber,
    overage_count: optionalNumber,
    overage_permitted: z.boolean().optional(),
    timestamp_utc: z.string().optional(),
  })
  .passthrough();

const quotaResponseSchema = z
  .object({
    id: z.number().int().positive(),
    login: z.string().min(1),
    copilot_plan: z.string().nullish(),
    quota_reset_date_utc: z.string().nullish(),
    quota_snapshots: z.record(z.string(), quotaSnapshotSchema),
  })
  .passthrough();

const githubUserSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
});

type QuotaSnapshot = z.infer<typeof quotaSnapshotSchema>;

const quotaLabels: Record<string, { label: string; unit: UsageBalance["unit"] }> = {
  chat: { label: "Chat credits", unit: "credits" },
  completions: { label: "Code completions", unit: "requests" },
  premium_interactions: { label: "Premium requests", unit: "requests" },
};

function publicCommandError(error: unknown): Error {
  const message = error instanceof Error ? error.message : "";
  if (/\b401\b|bad credentials|authentication failed|not logged in/i.test(message)) {
    return new Error("GitHub CLI authentication failed. Run gh auth login, then refresh usage.");
  }
  if (/\b403\b|\b404\b|forbidden|not found/i.test(message)) {
    return new Error(
      "GitHub did not allow access to Copilot quota for this account. Verify Copilot access and try again.",
    );
  }
  if (/\b429\b|rate limit/i.test(message)) {
    return new Error("GitHub rate-limited the Copilot quota request. Try refreshing later.");
  }
  return new Error(
    "GitHub CLI request failed. Check that gh is installed, authenticated, and online.",
  );
}

async function ghApi<T>(args: string[], schema: z.ZodType<T>): Promise<T> {
  try {
    const { stdout } = await execCommand("gh", args, {
      timeout: commandTimeoutMs,
      maxBuffer: 256 * 1024,
    });
    let response: unknown;
    try {
      response = JSON.parse(stdout);
    } catch {
      throw new Error("invalid-json");
    }
    const parsed = schema.safeParse(response);
    if (!parsed.success) throw new Error("invalid-response");
    return parsed.data;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "invalid-json" || error.message === "invalid-response")
    ) {
      throw new Error("GitHub returned an unrecognized Copilot usage response.");
    }
    throw publicCommandError(error);
  }
}

function usableIsoDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function quotaLabel(key: string, snapshot: QuotaSnapshot) {
  const quotaId = snapshot.quota_id ?? key;
  return quotaLabels[quotaId] ?? {
    label: quotaId.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()),
    unit: "credits" as const,
  };
}

function createReport(data: z.infer<typeof quotaResponseSchema>): UsageReport {
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];
  const resetAt = usableIsoDate(data.quota_reset_date_utc);
  const observedTimes = Object.values(data.quota_snapshots)
    .map((snapshot) => usableIsoDate(snapshot.timestamp_utc))
    .filter((value): value is string => value !== undefined)
    .map(Date.parse);
  const observedAt =
    observedTimes.length > 0 ? new Date(Math.max(...observedTimes)).toISOString() : undefined;

  for (const [key, snapshot] of Object.entries(data.quota_snapshots)) {
    const id = snapshot.quota_id ?? key;
    const quota = quotaLabel(key, snapshot);

    if (
      snapshot.overage_count !== undefined &&
      snapshot.overage_count !== null &&
      snapshot.overage_count > 0
    ) {
      balances.push({
        id: `${id}-overage`,
        label: `${quota.label} overage`,
        shortLabel: "req",
        used: snapshot.overage_count,
        unit: "requests",
        tone: "danger",
      });
    }
    if (snapshot.overage_permitted === true) {
      details.push({
        id: `${id}-overage-enabled`,
        label: `${quota.label} overage`,
        value: "Overage is enabled",
      });
    }

    if (snapshot.unlimited === true) {
      details.push({ id, label: quota.label, value: "Unlimited" });
      continue;
    }
    if (snapshot.has_quota === false) {
      details.push({ id, label: quota.label, value: "No included quota" });
      continue;
    }

    const limit = snapshot.entitlement ?? undefined;
    const remaining =
      snapshot.quota_remaining ??
      snapshot.remaining ??
      (limit !== undefined && snapshot.percent_remaining != null
        ? (limit * snapshot.percent_remaining) / 100
        : undefined);
    const used =
      limit !== undefined && remaining !== undefined
        ? Math.max(0, limit - remaining)
        : snapshot.credits_used ?? undefined;
    if (limit === undefined && remaining === undefined && used === undefined) continue;

    const usedPct =
      limit !== undefined && limit > 0 && used !== undefined ? (used / limit) * 100 : undefined;
    balances.push({
      id,
      label: quota.label,
      shortLabel: quota.unit === "credits" ? "cr" : "req",
      ...(used !== undefined ? { used } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(limit !== undefined ? { limit } : {}),
      unit: quota.unit,
      ...(resetAt ? { resetsAt: resetAt } : {}),
      tone:
        usedPct !== undefined
          ? toneFromUsedPct(usedPct)
          : balanceToneFromRemaining(remaining),
    });
  }

  const planLabel = data.copilot_plan
    ? `GitHub Copilot ${data.copilot_plan
        .replace(/[_-]+/g, " ")
        .replace(/\b\w/g, (letter) => letter.toUpperCase())}`
    : undefined;
  return {
    status: "available",
    ...(planLabel ? { planLabel } : {}),
    ...(observedAt ? { observedAt } : {}),
    windows: [],
    balances,
    ...(details.length > 0 ? { details } : {}),
  };
}

export function copilotUsageRegistration(): UsageSourceRegistration {
  return {
    id: "copilot-usage",
    label: "Copilot Usage",
    icon: "icon.svg",
    input: inputSchema,
    async discover(scope) {
      if (scope.kind !== "global") return [];
      const user = await ghApi(["api", "--hostname", "github.com", "/user"], githubUserSchema);
      return [
        {
          key: hashAccountKey(`github-copilot:${user.id}`),
          label: user.login,
          harness: "GitHub Copilot",
          input: { accountId: user.id },
        },
      ];
    },
    async fetch(value) {
      const { accountId } = inputSchema.parse(value);
      const quota = await ghApi(
        ["api", "--hostname", "github.com", "/copilot_internal/user"],
        quotaResponseSchema,
      );
      if (quota.id !== accountId) {
        throw new Error(
          "The active GitHub account changed after usage discovery. Refresh the Usage list.",
        );
      }
      return createReport(quota);
    },
  };
}
