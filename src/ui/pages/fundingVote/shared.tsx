import React from "react";
import {
  ActionIcon,
  Badge,
  Code,
  CopyButton,
  Group,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { OrganizationId, Organizations } from "@acm-uiuc/js-shared";
import {
  fundingVoteTesterPrefix,
  type FundingVoteOrganizationId,
} from "@common/types/fundingVote";
import { FundingVote, PassRule, ProofOfVote, VoteStage } from "./types";

export const orgName = (orgId: FundingVoteOrganizationId) =>
  orgId.startsWith(fundingVoteTesterPrefix)
    ? `Tester (${orgId.slice(fundingVoteTesterPrefix.length)})`
    : (Organizations[orgId as OrganizationId]?.name ?? orgId);

export const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });

const stageOrder: Record<VoteStage, number> = {
  open: 0,
  registration: 1,
  preparing: 1,
  closed: 2,
  tallied: 2,
  expired: 2,
  unavailable: 3,
};

const endTime = (vote: FundingVote) =>
  vote.stage === "expired" ? vote.deadline : vote.closedAt;

export const compareFundingVotesByTime = (a: FundingVote, b: FundingVote) => {
  const stageDifference = stageOrder[a.stage] - stageOrder[b.stage];
  if (stageDifference) {
    return stageDifference;
  }

  const aTime = endTime(a);
  const bTime = endTime(b);
  const timeDifference =
    stageOrder[a.stage] === stageOrder.closed
      ? (bTime ? Date.parse(bTime) : 0) - (aTime ? Date.parse(aTime) : 0)
      : (a.deadline ? Date.parse(a.deadline) : Number.MAX_SAFE_INTEGER) -
        (b.deadline ? Date.parse(b.deadline) : Number.MAX_SAFE_INTEGER);
  return timeDifference || b.createdAt.localeCompare(a.createdAt);
};

export const formatVoteClosingTime = (vote: FundingVote) => {
  if (vote.stage === "unavailable") {
    return "—";
  }
  if (stageOrder[vote.stage] === stageOrder.closed) {
    const label = vote.stage === "expired" ? "Expired" : "Closed";
    const time = endTime(vote);
    return time ? `${formatDateTime(time)} (${label})` : label;
  }
  return vote.deadline
    ? formatDateTime(vote.deadline)
    : "When ended by an admin";
};

/** One badge per vote: Open, Closed (counting), Passed, or Failed. */
export const StatusBadge: React.FC<{ vote: FundingVote }> = ({ vote }) => {
  if (vote.stage === "unavailable") {
    return (
      <Tooltip label="Try again shortly">
        <Badge color="yellow">Status unavailable</Badge>
      </Tooltip>
    );
  }
  if (vote.stage === "expired") {
    return <Badge color="gray">Expired</Badge>;
  }
  if (vote.stage === "registration" || vote.stage === "preparing") {
    return (
      <Badge color="gray">
        {vote.stage === "registration" ? "Registration" : "Preparing"}
      </Badge>
    );
  }
  if (vote.stage === "tallied" && vote.outcome) {
    return vote.outcome === "pass" ? (
      <Badge color="green">Passed</Badge>
    ) : (
      <Badge color="red">Failed</Badge>
    );
  }
  return vote.stage === "open" ? (
    <Badge color="blue">Open</Badge>
  ) : (
    <Badge color="gray">Closed</Badge>
  );
};

/** Short, plain-English passing rule. */
export const describeRule = (rule: PassRule) => {
  const comparison = rule.inclusive ? "at least" : "more than";
  return `Passes with ${comparison} ${rule.numerator}/${rule.denominator} Yes votes (abstentions don't count).`;
};

export const describeRuleDetail = (rule: PassRule) =>
  `${describeRule(rule)} If every organization abstains, it ${rule.zeroPass ? "passes" : "fails"}.`;

/** A long hex value with a copy button. */
export const HashField: React.FC<{
  label: string;
  value: string;
  description?: React.ReactNode;
}> = ({ label, value, description }) => (
  <Stack gap={4}>
    <Text size="sm" fw={500}>
      {label}
    </Text>
    {description && (
      <Text size="xs" c="dimmed">
        {description}
      </Text>
    )}
    <Group gap="xs" wrap="nowrap" align="center">
      <Code
        block
        style={{ flex: 1, minWidth: 0, wordBreak: "break-all" }}
        aria-label={label}
      >
        {value}
      </Code>
      <CopyButton value={value}>
        {({ copied, copy }) => (
          <Tooltip label={copied ? "Copied" : `Copy ${label.toLowerCase()}`}>
            <ActionIcon
              variant="subtle"
              color={copied ? "teal" : "gray"}
              onClick={copy}
              aria-label={`Copy ${label.toLowerCase()}`}
            >
              {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
            </ActionIcon>
          </Tooltip>
        )}
      </CopyButton>
    </Group>
  </Stack>
);

export const downloadJson = (filename: string, value: unknown) => {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
};

export const proofFilename = (proof: ProofOfVote) =>
  `proof-of-vote-${proof.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${proof.voteId}.json`;

/** Parse an uploaded proof-of-vote file, or explain what's wrong with it. */
export const parseProof = (
  text: string,
): { proof: ProofOfVote } | { error: string } => {
  try {
    const value = JSON.parse(text);
    if (
      value?.kind === "acm-funding-vote-proof" &&
      typeof value.voteId === "string" &&
      typeof value.fingerprint === "string" &&
      value.acknowledgement
    ) {
      return { proof: value as ProofOfVote };
    }
  } catch {
    // fall through
  }
  return {
    error:
      "That file isn't a proof of vote. Upload the file you downloaded right after voting.",
  };
};

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong.";
