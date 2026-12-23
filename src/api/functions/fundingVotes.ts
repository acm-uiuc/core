import { createHash } from "node:crypto";
import type { OrganizationId } from "@acm-uiuc/js-shared";
import {
  ConditionalCheckFailedException,
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
  type AttributeValue,
  type DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import {
  fundingVoteAuthorityStatus,
  fundingVoteId,
  type FundingVoteOrganizationId,
  type FundingVoteRule,
} from "common/types/fundingVote.js";

export const fundingVoteStatusTimeoutMs = 4_000;

export interface StoredFundingVote {
  voteId: string;
  // Existing votes use their original voteId on the authority.
  authorityId?: string;
  restartedFrom?: string;
  title: string;
  description?: string;
  createdAt: string;
  createdBy: string;
  deadline: string | null;
  rule: FundingVoteRule;
  organizations: FundingVoteOrganizationId[];
  commitments: Partial<Record<FundingVoteOrganizationId, string>>;
  revision: number;
  phase: "registration" | "preparing" | "expired";
  // Older records need these fields to reproduce their published binding.
  requestId?: string;
  requestVersion?: string;
  amountCents?: number;
  requestingOrg?: OrganizationId;
}

const authorityIdFor = (vote: StoredFundingVote) =>
  fundingVoteId.parse({ voteId: vote.authorityId ?? vote.voteId }).voteId;

export const voteDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const replacementVoteIdFor = (voteId: string) => {
  const hex = voteDigest([voteId, "funding-vote-restart-v1"])
    .slice(0, 32)
    .split("");
  hex[12] = "5";
  hex[16] = "8";
  const text = hex.join("");
  return [
    text.slice(0, 8),
    text.slice(8, 12),
    text.slice(12, 16),
    text.slice(16, 20),
    text.slice(20),
  ].join("-");
};

export const voteBinding = (vote: StoredFundingVote) => {
  const proposal = [vote.title, vote.description ?? null, vote.organizations];
  if (vote.requestId !== undefined) {
    return voteDigest([
      "acm-core-funding-vote-v1",
      vote.voteId,
      vote.requestId,
      vote.requestVersion,
      vote.amountCents,
      vote.requestingOrg,
      ...proposal,
    ]);
  }
  return voteDigest(["acm-core-funding-vote-v2", vote.voteId, ...proposal]);
};

export const getVoteAuthority = () =>
  process.env.FUNDING_VOTE_AUTHORITY_URL?.replace(/\/$/, "");

export const deadlinePassed = (deadline: string | null) =>
  deadline !== null && Date.parse(deadline) <= Date.now();

const tableName = () => {
  if (!process.env.FUNDING_VOTE_CORE_TABLE) {
    throw new Error("Funding votes are unavailable in this environment.");
  }
  return process.env.FUNDING_VOTE_CORE_TABLE;
};

export async function readFundingVote(client: DynamoDBClient, voteId: string) {
  const item = await client.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: { voteId: { S: voteId } },
      ConsistentRead: true,
    }),
  );
  return item.Item ? (unmarshall(item.Item) as StoredFundingVote) : undefined;
}

export async function listFundingVotes(client: DynamoDBClient) {
  const votes: StoredFundingVote[] = [];
  let key: Record<string, AttributeValue> | undefined;
  do {
    const result = await client.send(
      new ScanCommand({
        TableName: tableName(),
        ExclusiveStartKey: key,
        ConsistentRead: true,
      }),
    );
    votes.push(
      ...(result.Items ?? []).map(
        (item) => unmarshall(item) as StoredFundingVote,
      ),
    );
    key = result.LastEvaluatedKey;
  } while (key);
  return votes.sort((first, second) =>
    second.createdAt.localeCompare(first.createdAt),
  );
}

export async function saveFundingVote(
  client: DynamoDBClient,
  vote: StoredFundingVote,
  previous?: number,
) {
  try {
    await client.send(
      new PutItemCommand({
        TableName: tableName(),
        Item: marshall(vote, { removeUndefinedValues: true }),
        ...(previous === undefined
          ? { ConditionExpression: "attribute_not_exists(voteId)" }
          : {
              ConditionExpression: vote.authorityId
                ? "revision = :revision AND authorityId = :authorityId"
                : "revision = :revision AND attribute_not_exists(authorityId)",
              ExpressionAttributeValues: {
                ":revision": { N: String(previous) },
                ...(vote.authorityId && {
                  ":authorityId": { S: vote.authorityId },
                }),
              },
            }),
      }),
    );
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      return false;
    }
    throw error;
  }
}

export async function authorityStatus(
  vote: StoredFundingVote,
  signal?: AbortSignal,
) {
  if (vote.phase !== "preparing") {
    return undefined;
  }
  const origin = getVoteAuthority();
  if (!origin) {
    return undefined;
  }
  const statusSignal =
    signal ?? AbortSignal.timeout(fundingVoteStatusTimeoutMs);
  statusSignal.throwIfAborted();
  const statusUrl = new URL(origin);
  statusUrl.pathname = `${statusUrl.pathname.replace(/\/$/, "")}/elections/${authorityIdFor(vote)}`;
  const response = await fetch(statusUrl, {
    redirect: "error",
    signal: statusSignal,
  });
  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error("Could not read voting service status.");
  }
  return fundingVoteAuthorityStatus.parse(await response.json());
}

export async function presentFundingVote(
  vote: StoredFundingVote,
  eligibleOrgs: FundingVoteOrganizationId[],
  listStatusSignal?: AbortSignal,
) {
  let statusUnavailable = false;
  const status = await authorityStatus(vote, listStatusSignal).catch(
    (error) => {
      // Lists can show a partial result. Individual vote operations need live status.
      if (!listStatusSignal) {
        throw error;
      }
      statusUnavailable = true;
      return undefined;
    },
  );
  const { commitments, phase } = vote;
  const stage =
    phase === "registration" && deadlinePassed(vote.deadline)
      ? "expired"
      : phase;
  return {
    voteId: vote.voteId,
    authorityId: vote.authorityId,
    restartedFrom: vote.restartedFrom,
    title: vote.title,
    description: vote.description,
    createdAt: vote.createdAt,
    createdBy: vote.createdBy,
    deadline: vote.deadline,
    closedAt: status?.closed_at,
    rule: vote.rule,
    organizations: vote.organizations,
    scheme: "acm-voting-v5" as const,
    authorityUrl: getVoteAuthority(),
    proposalBinding: voteBinding(vote),
    stage: statusUnavailable
      ? "unavailable"
      : status?.phase === "closing"
        ? "closed"
        : (status?.phase ?? stage),
    outcome: status?.outcome ?? undefined,
    fingerprint: status?.fingerprint ?? "",
    eligibleOrgs,
    registeredOrgs: eligibleOrgs.filter(
      (org) => commitments[org] !== undefined,
    ),
  };
}

let queue: SQSClient | undefined;

export async function notifyFundingVote(
  vote: StoredFundingVote,
  action: "prepare" | "close",
) {
  const id = authorityIdFor(vote);
  const command =
    action === "close"
      ? { action, id }
      : {
          action,
          id,
          request: {
            title: vote.title,
            roster_size: vote.organizations.length,
            commitments: Object.values(vote.commitments)
              .filter((commitment) => commitment !== undefined)
              .sort((first, second) => first.localeCompare(second, "en")),
            deadline: vote.deadline
              ? Math.floor(Date.parse(vote.deadline) / 1000)
              : null,
            rule: {
              numerator: vote.rule.numerator,
              denominator: vote.rule.denominator,
              inclusive: vote.rule.inclusive,
              zero_pass: vote.rule.zeroPass,
            },
            binding: voteBinding(vote),
          },
        };
  const queueUrl = process.env.FUNDING_VOTE_JOBS_QUEUE;
  if (queueUrl) {
    queue ??= new SQSClient({ region: process.env.FUNDING_VOTE_REGION });
    await queue.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(command),
      }),
    );
    return;
  }
  const localToken = process.env.FUNDING_VOTE_LOCAL_CONTROL_TOKEN;
  const origin = getVoteAuthority();
  if (
    process.env.RunEnvironment !== "dev" ||
    !origin ||
    !localToken ||
    !["127.0.0.1", "localhost"].includes(new URL(origin).hostname)
  ) {
    throw new Error("Voting service job transport is unavailable.");
  }
  const response = await fetch(`${origin}/internal/jobs`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Vote-Control": localToken,
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) {
    throw new Error("Could not start the voting service job.");
  }
}
