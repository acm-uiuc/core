import { DeleteItemCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { ConfigType, genericConfig, SecretConfig } from "common/config.js";
import {
  ResourceConflictError,
  ServiceUnavailableError,
  UnauthorizedError,
} from "common/errors/index.js";
import {
  RampFund,
  RampTarget,
  rampBusinessSchema,
  rampErrorResponseSchema,
  rampFundResourceSchema,
  RampFundResource,
  rampTokenResponseSchema,
  rampUserSchema,
  RampUser,
} from "common/types/stripe.js";
import { getAllUserEmails } from "common/utils.js";
import { AadToken } from "api/plugins/auth.js";
import * as z from "zod/v4";
import { getItemFromCache, insertItemIntoCache } from "../cache.js";
import { awsOptions } from "../stripe.js";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "crypto";

const TOKEN_SCOPE = "business:read users:read funds:read funds:write";
const TOKEN_CACHE_SKEW_SECONDS = 30;
const PAGE_SIZE = 100;
const MAX_PAGES = 1_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const BUSINESS_IDENTITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const USERS_PATH = "/developer/v1/users";
const FUNDS_PATH = "/developer/v1/funds";

// Immutable per-invocation snapshot; `deadline` bounds every remote/cache call.
export type RampProviderContext = {
  secretConfig: SecretConfig;
  environmentConfig: ConfigType;
  dynamoClient: DynamoDBClient;
  deadline: number;
};

export type RampSession = {
  token: string;
  businessId: string;
};

// `creatorTenantId`/`creatorObjectId` are provenance, never a grant.
export type RampIdentity = {
  namespace: "sandbox" | "production";
  businessId: string;
  rampUserId: string;
  creatorTenantId: string;
  creatorObjectId: string;
};

export type RampTargetValidation =
  | { status: "eligible"; limitCents: number; displayName: string }
  | { status: "fund_missing" | "access_revoked" | "fund_ineligible" };

export type RampFundLimitResult = {
  status: "confirmed" | "fund_missing" | "rejected" | "unconfirmed";
  evidence?: string;
};

// Per-invocation memoization (no cross-invocation permission cache).
const contextSessions = new WeakMap<
  RampProviderContext,
  Promise<RampSession>
>();
const identityUsers = new WeakMap<RampIdentity, RampUser>();

// ---- Private helpers ----

function namespaceForBaseUrl(baseUrl: string): "sandbox" | "production" {
  if (baseUrl === "https://demo-api.ramp.com") {
    return "sandbox";
  }
  if (baseUrl === "https://api.ramp.com") {
    return "production";
  }
  throw new ServiceUnavailableError({
    message: `Unrecognized Ramp API base URL: ${baseUrl}.`,
  });
}

function assertDeadline(context: RampProviderContext): void {
  if (Date.now() >= context.deadline) {
    throw new ServiceUnavailableError({
      message: "Ramp provider deadline exceeded.",
    });
  }
}

function cacheRequestOptions(context: RampProviderContext) {
  assertDeadline(context);
  try {
    return awsOptions(context.deadline);
  } catch {
    throw new ServiceUnavailableError({
      message: "Ramp provider deadline exceeded.",
    });
  }
}

function assertNamespace(
  context: RampProviderContext,
  namespace: string,
): void {
  const currentNamespace = namespaceForBaseUrl(
    context.environmentConfig.RampApiBaseUrl,
  );
  if (namespace !== currentNamespace) {
    throw new ServiceUnavailableError({
      message: `Ramp namespace drifted from ${namespace} to ${currentNamespace}.`,
    });
  }
}

// One bounded Ramp HTTP request: deadline-bound, size-capped body, no redirects
// so a 3xx/status-only response can never be mistaken for execution.
async function rampRequest(
  context: RampProviderContext,
  url: string,
  init: RequestInit,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  assertDeadline(context);
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Math.max(1, context.deadline - Date.now()),
  );
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      redirect: "manual",
    });
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (contentLength > MAX_RESPONSE_BYTES) {
      throw new ServiceUnavailableError({
        message: "Ramp response exceeded the body size limit.",
      });
    }
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    let bytesRead = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          bytesRead += value.byteLength;
          if (bytesRead > MAX_RESPONSE_BYTES) {
            throw new ServiceUnavailableError({
              message: "Ramp response exceeded the body size limit.",
            });
          }
          chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
      } finally {
        reader.releaseLock();
      }
    }
    const text = chunks.join("");
    let body: unknown;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = undefined;
      }
    }
    // Do NOT throw after a completed response was read and parsed: discarding a
    // valid 200 PATCH response at deadline+1ms would falsely mark it unconfirmed.
    return { status: response.status, headers: response.headers, body };
  } catch (error) {
    if (error instanceof ServiceUnavailableError) {
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new ServiceUnavailableError({
        message: "Ramp provider request timed out.",
      });
    }
    throw new ServiceUnavailableError({
      message: "Ramp provider request failed.",
    });
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

// The access token can change fund limits, and the cache table is shared with
// other features, so it is cached encrypted under a key derived from the client
// secret. Only holders of the Ramp credentials can use a cached token.
function tokenCacheKey(clientSecret: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", clientSecret, "", "ramp-access-token-cache", 32),
  );
}

function encryptToken(token: string, clientSecret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenCacheKey(clientSecret), iv);
  const ciphertext = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
    "base64",
  );
}

function decryptToken(sealed: string, clientSecret: string): string | null {
  try {
    const data = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      tokenCacheKey(clientSecret),
      data.subarray(0, 12),
    );
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      decipher.update(data.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

function sessionCacheKeys(context: RampProviderContext) {
  const clientId = context.secretConfig.ramp_client_id;
  const clientSecret = context.secretConfig.ramp_client_secret;
  if (!clientId || !clientSecret) {
    throw new ServiceUnavailableError({
      message: "Ramp client credentials are not configured.",
    });
  }
  const baseUrl = context.environmentConfig.RampApiBaseUrl;
  const digest = createHash("sha256")
    .update(JSON.stringify([clientId, clientSecret]))
    .digest("hex");
  return {
    clientId,
    clientSecret,
    baseUrl,
    tokenKey: `ramp_access_token_${baseUrl}_${digest}`,
    businessKey: `ramp_business_${baseUrl}_${digest}`,
  };
}

async function invalidateCachedToken(
  context: RampProviderContext,
): Promise<void> {
  contextSessions.delete(context);
  const { tokenKey } = sessionCacheKeys(context);
  await context.dynamoClient
    .send(
      new DeleteItemCommand({
        TableName: genericConfig.CacheDynamoTableName,
        Key: marshall({ primaryKey: tokenKey }),
      }),
      cacheRequestOptions(context),
    )
    .catch(() => undefined);
}

async function fetchSession(
  context: RampProviderContext,
  forceFreshToken = false,
): Promise<RampSession> {
  const { clientId, clientSecret, baseUrl, tokenKey, businessKey } =
    sessionCacheKeys(context);

  const [cachedToken, cachedBusiness] = await Promise.all([
    forceFreshToken
      ? Promise.resolve(null)
      : getItemFromCache(
          context.dynamoClient,
          tokenKey,
          cacheRequestOptions(context),
        ).catch(() => {
          throw new ServiceUnavailableError({
            message: "Ramp token cache unavailable.",
          });
        }),
    getItemFromCache(
      context.dynamoClient,
      businessKey,
      cacheRequestOptions(context),
    ).catch(() => {
      throw new ServiceUnavailableError({
        message: "Ramp business cache unavailable.",
      });
    }),
  ]);

  const decryptedToken =
    cachedToken && typeof cachedToken.encryptedToken === "string"
      ? decryptToken(cachedToken.encryptedToken, clientSecret)
      : null;

  let token: string;
  if (decryptedToken) {
    token = decryptedToken;
  } else {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString(
      "base64",
    );
    const { status, body } = await rampRequest(
      context,
      `${baseUrl}/developer/v1/token`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          grant_type: "client_credentials",
          scope: TOKEN_SCOPE,
        }),
      },
    );
    if (status !== 200) {
      throw new ServiceUnavailableError({
        message: `Ramp token acquisition failed (HTTP ${status}).`,
      });
    }
    const parsed = rampTokenResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ServiceUnavailableError({
        message: "Ramp token response was malformed.",
      });
    }
    const expireAt = new Date(
      Date.now() + (parsed.data.expires_in - TOKEN_CACHE_SKEW_SECONDS) * 1000,
    );
    await insertItemIntoCache(
      context.dynamoClient,
      tokenKey,
      {
        encryptedToken: encryptToken(parsed.data.access_token, clientSecret),
      },
      expireAt,
      cacheRequestOptions(context),
    ).catch(() => {
      throw new ServiceUnavailableError({
        message: "Ramp token cache unavailable.",
      });
    });
    token = parsed.data.access_token;
  }

  let businessId: string;
  if (cachedBusiness && typeof cachedBusiness.businessId === "string") {
    businessId = cachedBusiness.businessId;
  } else {
    const { status, body } = await rampRequest(
      context,
      `${baseUrl}/developer/v1/business`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (status !== 200) {
      throw new ServiceUnavailableError({
        message: `Ramp business lookup failed (HTTP ${status}).`,
      });
    }
    const parsed = rampBusinessSchema.safeParse(body);
    if (!parsed.success) {
      throw new ServiceUnavailableError({
        message: "Ramp business response was malformed.",
      });
    }
    await insertItemIntoCache(
      context.dynamoClient,
      businessKey,
      { businessId: parsed.data.id },
      new Date(Date.now() + BUSINESS_IDENTITY_TTL_MS),
      cacheRequestOptions(context),
    ).catch(() => {
      throw new ServiceUnavailableError({
        message: "Ramp business cache unavailable.",
      });
    });
    businessId = parsed.data.id;
  }

  return { token, businessId };
}

// One client-credentials session per invocation: memoized on context so repeated
// provider operations in the same request don't re-read Dynamo cache.
async function acquireSession(
  context: RampProviderContext,
  forceFreshToken = false,
): Promise<RampSession> {
  if (forceFreshToken) {
    await invalidateCachedToken(context);
  }
  const existing = contextSessions.get(context);
  if (existing) {
    return existing;
  }
  const promise = fetchSession(context, forceFreshToken).catch((error) => {
    contextSessions.delete(context);
    throw error;
  });
  contextSessions.set(context, promise);
  return promise;
}

async function loadVerifiedSession(
  context: RampProviderContext,
  namespace: string,
  expectedBusinessId: string,
): Promise<RampSession> {
  assertNamespace(context, namespace);
  const session = await acquireSession(context);
  if (session.businessId !== expectedBusinessId) {
    throw new ServiceUnavailableError({
      message: "Ramp integration business drifted.",
    });
  }
  return session;
}

// Fail closed on any next-page URL that is not the exact configured endpoint,
// path, and required filters. Multi-value filters (CSV or repeated query params)
// are compared as normalized sets so reordering doesn't falsely reject pages.
function assertNextPageUrl(
  next: string,
  baseUrl: string,
  path: string,
  requiredFilters: Record<string, string>,
): void {
  let parsed: URL;
  try {
    parsed = new URL(next);
  } catch {
    throw new ServiceUnavailableError({
      message: "Ramp returned a malformed next-page URL.",
    });
  }
  const base = new URL(baseUrl);
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== base.origin ||
    parsed.pathname !== path
  ) {
    throw new ServiceUnavailableError({
      message: "Ramp next-page URL did not match the configured endpoint.",
    });
  }
  for (const [key, value] of Object.entries(requiredFilters)) {
    const expectedValues = value.split(",").filter(Boolean).sort();
    const actualValues = parsed.searchParams
      .getAll(key)
      .flatMap((entry) => entry.split(","))
      .filter(Boolean)
      .sort();
    if (
      actualValues.length !== expectedValues.length ||
      actualValues.some((entry, idx) => entry !== expectedValues[idx])
    ) {
      throw new ServiceUnavailableError({
        message: `Ramp next-page URL dropped required filter ${key}.`,
      });
    }
  }
}

async function authenticatedRead(
  context: RampProviderContext,
  initialToken: string,
  url: string,
): Promise<{
  status: number;
  headers: Headers;
  body: unknown;
  token: string;
}> {
  const first = await rampRequest(context, url, {
    headers: { Authorization: `Bearer ${initialToken}` },
  });
  if (first.status !== 401) {
    return { ...first, token: initialToken };
  }
  // A cached token may have been revoked early; refresh once for read calls.
  const refreshed = await acquireSession(context, true);
  const retry = await rampRequest(context, url, {
    headers: { Authorization: `Bearer ${refreshed.token}` },
  });
  return { ...retry, token: refreshed.token };
}

async function fetchAllPages<S extends z.ZodTypeAny>(
  context: RampProviderContext,
  initialToken: string,
  path: string,
  requiredFilters: Record<string, string>,
  itemSchema: S,
): Promise<z.infer<S>[]> {
  const baseUrl = context.environmentConfig.RampApiBaseUrl;
  const params = new URLSearchParams({
    page_size: String(PAGE_SIZE),
    ...requiredFilters,
  });
  const collected: z.infer<S>[] = [];
  let next: string | null = `${baseUrl}${path}?${params.toString()}`;
  let token = initialToken;
  for (let page = 0; page < MAX_PAGES && next !== null; page++) {
    assertDeadline(context);
    assertNextPageUrl(next, baseUrl, path, requiredFilters);
    const result = await authenticatedRead(context, token, next);
    token = result.token;
    if (result.status !== 200) {
      throw new ServiceUnavailableError({
        message: `Ramp list request failed (HTTP ${result.status}).`,
      });
    }
    const parsed = z
      .object({
        data: z.array(itemSchema),
        page: z.object({ next: z.string().nullable() }),
      })
      .safeParse(result.body);
    if (!parsed.success) {
      throw new ServiceUnavailableError({
        message: "Ramp list response was malformed.",
      });
    }
    collected.push(...parsed.data.data);
    next = parsed.data.page.next;
  }
  if (next !== null) {
    throw new ServiceUnavailableError({
      message: "Ramp pagination exceeded its bounded page count.",
    });
  }
  return collected;
}

async function fetchResource<T extends z.ZodTypeAny>(
  context: RampProviderContext,
  token: string,
  url: string,
  resource: "user" | "fund",
  schema: T,
): Promise<z.infer<T> | null> {
  const { status, body } = await authenticatedRead(context, token, url);
  if (status === 404 && rampErrorResponseSchema.safeParse(body).success) {
    return null;
  }
  if (status !== 200) {
    throw new ServiceUnavailableError({
      message: `Ramp ${resource} lookup failed (HTTP ${status}).`,
    });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ServiceUnavailableError({
      message: `Ramp ${resource} response was malformed.`,
    });
  }
  return parsed.data;
}

function isEligibleFund(fund: RampFundResource): boolean {
  if (fund.state !== "ACTIVE") {
    return false;
  }
  const restrictions = fund.spending_restrictions;
  if (
    restrictions === null ||
    restrictions.interval !== "TOTAL" ||
    restrictions.temporary_limit !== null
  ) {
    return false;
  }
  const limit = restrictions.limit;
  return (
    limit !== null &&
    limit.currency_code === "USD" &&
    Number.isSafeInteger(limit.amount) &&
    limit.amount >= 0
  );
}

function isAdministrator(user: RampUser): boolean {
  return user.role === "BUSINESS_ADMIN" || user.role === "BUSINESS_OWNER";
}

// The one management predicate shared by listing and validation.
function userHasFundAccess(
  user: RampUser,
  fund: RampFundResource,
  appearsInOwnerFilteredList: boolean,
): boolean {
  if (user.status !== "USER_ACTIVE") {
    return false;
  }
  if (isAdministrator(user)) {
    return true;
  }
  if (!appearsInOwnerFilteredList) {
    return false;
  }
  const membership = fund.members.find((member) => member.user_id === user.id);
  return membership !== undefined && membership.suspension === null;
}

// ---- Exported provider operations ----

// Pre-acquire a verified session before entering `applying` so transient cache
// or OAuth failures defer cleanly while still `pending`.
export async function acquireVerifiedRampSession(
  context: RampProviderContext,
  target: Pick<RampTarget, "namespace" | "businessId">,
): Promise<RampSession> {
  return loadVerifiedSession(context, target.namespace, target.businessId);
}

// Resolve a verified Entra token to its matching active Ramp user, or null.
export async function resolveRampIdentity({
  context,
  tokenPayload,
}: {
  context: RampProviderContext;
  tokenPayload: AadToken | undefined;
}): Promise<RampIdentity | null> {
  if (!tokenPayload) {
    throw new UnauthorizedError({
      message: "Personal Ramp selection requires a verified user token.",
    });
  }
  const { oid, tid, iss, email, upn } = tokenPayload;
  const expectedIssuers = [
    `https://sts.windows.net/${genericConfig.EntraTenantId}/`,
    `https://login.microsoftonline.com/${genericConfig.EntraTenantId}/v2.0`,
  ];
  if (!z.uuid().safeParse(oid).success) {
    throw new UnauthorizedError({
      message: "Ramp selection requires a valid user object id.",
    });
  }
  if (tid !== genericConfig.EntraTenantId || !expectedIssuers.includes(iss)) {
    throw new UnauthorizedError({
      message: "Ramp selection requires a token from the configured tenant.",
    });
  }
  if (!email && !upn) {
    throw new UnauthorizedError({
      message: "Ramp selection requires an email or UPN claim.",
    });
  }

  const { token, businessId } = await acquireSession(context);
  const namespace = namespaceForBaseUrl(
    context.environmentConfig.RampApiBaseUrl,
  );

  const aliases = new Set<string>();
  for (const raw of [email, upn]) {
    if (!raw) {
      continue;
    }
    const normalized = raw.trim().toLowerCase();
    aliases.add(normalized);
    for (const alias of getAllUserEmails(normalized)) {
      aliases.add(alias);
    }
  }

  const aliasList = [...aliases];
  const aliasResults = await Promise.all(
    aliasList.map((alias) =>
      fetchAllPages(
        context,
        token,
        USERS_PATH,
        { email: alias },
        rampUserSchema,
      ).then((users) => ({ alias, users })),
    ),
  );

  const matches = new Map<string, RampUser>();
  for (const { alias, users } of aliasResults) {
    for (const user of users) {
      if (user.email.trim().toLowerCase() === alias) {
        matches.set(user.id, user);
      }
    }
  }

  if (matches.size === 0) {
    return null;
  }
  if (matches.size > 1) {
    throw new ResourceConflictError({
      message: "Multiple Ramp users match this account.",
    });
  }
  const user = matches.values().next().value;
  if (
    !user ||
    user.status !== "USER_ACTIVE" ||
    user.business_id === null ||
    user.business_id !== businessId
  ) {
    return null;
  }

  const identity: RampIdentity = {
    namespace,
    businessId,
    rampUserId: user.id,
    creatorTenantId: tid,
    creatorObjectId: oid,
  };
  identityUsers.set(identity, user);
  return identity;
}

// Eligible funds an identity may target: admins/owners see all; others only
// funds where they hold unsuspended OWNER/COOWNER membership.
export async function listEligibleRampFunds({
  context,
  identity,
}: {
  context: RampProviderContext;
  identity: RampIdentity;
}): Promise<RampFund[]> {
  const { token, businessId } = await loadVerifiedSession(
    context,
    identity.namespace,
    identity.businessId,
  );
  const user =
    identityUsers.get(identity) ??
    (await fetchResource(
      context,
      token,
      `${context.environmentConfig.RampApiBaseUrl}${USERS_PATH}/${identity.rampUserId}`,
      "user",
      rampUserSchema,
    ));
  if (
    !user ||
    user.status !== "USER_ACTIVE" ||
    user.business_id !== businessId
  ) {
    return [];
  }

  const admin = isAdministrator(user);
  const funds = admin
    ? await fetchAllPages(
        context,
        token,
        FUNDS_PATH,
        {},
        rampFundResourceSchema,
      )
    : await fetchAllPages(
        context,
        token,
        FUNDS_PATH,
        { user_id: identity.rampUserId, member_roles: "OWNER,COOWNER" },
        rampFundResourceSchema,
      );

  return funds
    .filter((fund) => isEligibleFund(fund))
    .filter((fund) => userHasFundAccess(user, fund, !admin))
    .map((fund) => ({ id: fund.id, displayName: fund.display_name }));
}

// Freshly revalidate a pinned target: namespace/business must still match,
// the fund must exist and be eligible, and the user must still hold access.
export async function validateRampTarget({
  context,
  target,
  resolvedIdentity,
}: {
  context: RampProviderContext;
  target: Omit<RampTarget, "fundName">;
  resolvedIdentity?: RampIdentity;
}): Promise<RampTargetValidation> {
  const { token, businessId } = await loadVerifiedSession(
    context,
    target.namespace,
    target.businessId,
  );
  const baseUrl = context.environmentConfig.RampApiBaseUrl;
  const cachedUser =
    resolvedIdentity && resolvedIdentity.rampUserId === target.rampUserId
      ? identityUsers.get(resolvedIdentity)
      : undefined;

  const [fund, user] = await Promise.all([
    fetchResource(
      context,
      token,
      `${baseUrl}${FUNDS_PATH}/${target.fundId}`,
      "fund",
      rampFundResourceSchema,
    ),
    cachedUser
      ? Promise.resolve(cachedUser)
      : fetchResource(
          context,
          token,
          `${baseUrl}${USERS_PATH}/${target.rampUserId}`,
          "user",
          rampUserSchema,
        ),
  ]);

  if (fund === null || fund.state === "TERMINATED") {
    return { status: "fund_missing" };
  }
  if (!isEligibleFund(fund)) {
    return { status: "fund_ineligible" };
  }
  if (
    !user ||
    user.status !== "USER_ACTIVE" ||
    user.business_id !== businessId
  ) {
    return { status: "access_revoked" };
  }

  const admin = isAdministrator(user);
  let appearsInOwnerFilteredList = false;
  if (!admin) {
    const ownerFunds = await fetchAllPages(
      context,
      token,
      FUNDS_PATH,
      { user_id: target.rampUserId, member_roles: "OWNER,COOWNER" },
      rampFundResourceSchema,
    );
    const listedFund = ownerFunds.find(
      (candidate) => candidate.id === target.fundId,
    );
    // Fresh fund GET and filtered-list data must agree on eligibility & access.
    appearsInOwnerFilteredList =
      listedFund !== undefined &&
      isEligibleFund(listedFund) &&
      userHasFundAccess(user, listedFund, true);
  }
  if (!userHasFundAccess(user, fund, appearsInOwnerFilteredList)) {
    return { status: "access_revoked" };
  }

  const limit = fund.spending_restrictions?.limit;
  if (!limit) {
    throw new ServiceUnavailableError({
      message: "Eligible fund is missing its limit.",
    });
  }
  return {
    status: "eligible",
    limitCents: limit.amount,
    displayName: fund.display_name,
  };
}

// Set an absolute fund limit. No automatic PATCH retry: timeout/5xx/lost
// connection/redirect/malformed 2xx is unconfirmed. Evidence never carries
// credentials.
export async function setRampFundLimit({
  context,
  target,
  amountCents,
  idempotencyKey,
  session,
}: {
  context: RampProviderContext;
  target: RampTarget;
  amountCents: number;
  idempotencyKey: string;
  session?: RampSession;
}): Promise<RampFundLimitResult> {
  if (
    !Number.isSafeInteger(amountCents) ||
    amountCents < 0 ||
    idempotencyKey.length === 0 ||
    idempotencyKey.length > 255
  ) {
    return {
      status: "rejected",
      evidence: "Invalid limit or idempotency key; no PATCH dispatched.",
    };
  }
  if (
    target.namespace === "production" &&
    context.secretConfig.ramp_credits_enabled !== true
  ) {
    return {
      status: "rejected",
      evidence: "Production Ramp credits are disabled; no PATCH dispatched.",
    };
  }
  let resolvedSession: RampSession;
  try {
    assertNamespace(context, target.namespace);
    resolvedSession = session ?? (await acquireSession(context));
  } catch (error) {
    return {
      status: "rejected",
      evidence:
        error instanceof Error
          ? error.message
          : "Pre-write provider check failed.",
    };
  }
  if (resolvedSession.businessId !== target.businessId) {
    return {
      status: "rejected",
      evidence: "Ramp integration business drifted before write.",
    };
  }
  if (Date.now() >= context.deadline) {
    return {
      status: "rejected",
      evidence: "Provider deadline expired; no PATCH dispatched.",
    };
  }

  const url = `${context.environmentConfig.RampApiBaseUrl}${FUNDS_PATH}/${target.fundId}`;
  let response: { status: number; headers: Headers; body: unknown };
  try {
    response = await rampRequest(context, url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${resolvedSession.token}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        spending_restrictions: {
          limit: { amount: amountCents, currency_code: "USD" },
        },
      }),
    });
  } catch (error) {
    return {
      status: "unconfirmed",
      evidence:
        error instanceof Error ? error.message : "PATCH request failed.",
    };
  }

  const traceId = response.headers.get("x-trace-id")?.slice(0, 512);
  const evidence = (extra?: Record<string, unknown>): string =>
    JSON.stringify({ httpStatus: response.status, traceId, ...extra });

  const parsedError = rampErrorResponseSchema.safeParse(response.body);
  // Documented validation/auth/resource errors prove rejection only with a
  // structured provider response. Bare/intermediary 4xx and 429 stay uncertain.
  if (parsedError.success && response.status === 404) {
    return {
      status: "fund_missing",
      evidence: evidence({ errorCode: parsedError.data.error_v2.error_code }),
    };
  }
  if (
    parsedError.success &&
    (response.status === 400 ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 422)
  ) {
    return {
      status: "rejected",
      evidence: evidence({ errorCode: parsedError.data.error_v2.error_code }),
    };
  }
  if (response.status !== 200) {
    return { status: "unconfirmed", evidence: evidence() };
  }

  const parsed = rampFundResourceSchema.safeParse(response.body);
  if (!parsed.success || parsed.data.id !== target.fundId) {
    return {
      status: "unconfirmed",
      evidence: evidence({ reason: "malformed or mismatched fund response" }),
    };
  }
  const limit = parsed.data.spending_restrictions?.limit;
  if (
    limit === null ||
    limit === undefined ||
    limit.currency_code !== "USD" ||
    limit.amount !== amountCents
  ) {
    return {
      status: "unconfirmed",
      evidence: evidence({ reason: "unconfirmed limit value" }),
    };
  }
  return { status: "confirmed", evidence: evidence() };
}
