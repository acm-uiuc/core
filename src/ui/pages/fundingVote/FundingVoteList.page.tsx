import React, { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Container,
  Group,
  Loader,
  Text,
  Title,
} from "@mantine/core";
import { IconAlertCircle, IconCircleCheck } from "@tabler/icons-react";
import { useNavigate } from "react-router-dom";
import { AuthGuard } from "@ui/components/AuthGuard";
import { useAuth } from "@ui/components/AuthContext";
import { Column, ResponsiveTable } from "@ui/components/ResponsiveTable";
import { eligibleOrgsFor } from "./config";
import { useFundingVoteApi } from "./useFundingVoteApi";
import { FundingVote, FundingVoteApi, MyBallot } from "./types";
import {
  errorMessage,
  formatCents,
  formatDateTime,
  orgName,
  StatusBadge,
} from "./shared";

type VoteState = "voted" | "needs-vote" | "missed" | "not-eligible";

interface Row {
  vote: FundingVote;
  voteState: VoteState;
}

const stateOrder: Record<VoteState, number> = {
  "needs-vote": 0,
  voted: 1,
  "not-eligible": 2,
  missed: 3,
};

export const FundingVoteListPage: React.FC<{ api?: FundingVoteApi }> = ({
  api: injectedApi,
}) => {
  const navigate = useNavigate();
  const { orgRoles, userData } = useAuth();
  const api = useFundingVoteApi(userData?.email, injectedApi);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const votes = await api.listVotes();
        const ballots = await Promise.all(
          votes.map((v) => api.getMyBallots(v.voteId)),
        );
        const result = votes.map((vote, i): Row => {
          const eligible = eligibleOrgsFor(vote, orgRoles);
          const mine: MyBallot[] = ballots[i].filter((b) =>
            eligible.includes(b.orgId),
          );
          let voteState: VoteState = "not-eligible";
          if (eligible.length > 0) {
            if (mine.length === eligible.length) {
              voteState = "voted";
            } else {
              voteState = vote.stage === "open" ? "needs-vote" : "missed";
            }
          }
          return { vote, voteState };
        });
        // Things you still need to vote on come first, then open votes.
        result.sort(
          (a, b) =>
            stateOrder[a.voteState] - stateOrder[b.voteState] ||
            Number(b.vote.stage === "open") - Number(a.vote.stage === "open") ||
            b.vote.createdAt.localeCompare(a.vote.createdAt),
        );
        if (!cancelled) {
          setRows(result);
        }
      } catch (e) {
        if (!cancelled) {
          setError(errorMessage(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, orgRoles]);

  const open = (row: Row) => navigate(`/fundingVote/${row.vote.voteId}`);

  const columns: Column<Row>[] = [
    {
      key: "title",
      label: "Funding Request",
      isPrimaryColumn: true,
      render: ({ vote }) => (
        <Group gap="xs">
          <Text fw={500}>{vote.title}</Text>
          <StatusBadge vote={vote} />
        </Group>
      ),
    },
    {
      key: "requestingOrg",
      label: "Requested By",
      render: ({ vote }) => orgName(vote.requestingOrg),
    },
    {
      key: "amount",
      label: "Amount",
      render: ({ vote }) => formatCents(vote.amountCents),
    },
    {
      key: "closes",
      label: "Voting Closes",
      render: ({ vote }) =>
        vote.stage !== "open"
          ? "Closed"
          : vote.deadline
            ? formatDateTime(vote.deadline)
            : "When ended by an admin",
    },
    {
      key: "yourVote",
      label: "Your Vote",
      render: ({ voteState }) => {
        switch (voteState) {
          case "voted":
            return (
              <Group gap={4} c="green">
                <IconCircleCheck size={16} />
                <Text size="sm">Already voted</Text>
              </Group>
            );
          case "needs-vote":
            return (
              <Text size="sm" fw={600} c="blue">
                Not voted yet
              </Text>
            );
          case "missed":
            return (
              <Text size="sm" c="dimmed">
                Didn't vote
              </Text>
            );
          default:
            return (
              <Text size="sm" c="dimmed">
                Not voting
              </Text>
            );
        }
      },
    },
    {
      key: "actions",
      label: "",
      hideMobileLabel: true,
      render: (row) =>
        row.voteState === "needs-vote" ? (
          <Button
            size="xs"
            onClick={(e) => {
              e.stopPropagation();
              open(row);
            }}
          >
            Vote
          </Button>
        ) : (
          <Button
            size="xs"
            variant="light"
            onClick={(e) => {
              e.stopPropagation();
              open(row);
            }}
          >
            {row.vote.stage === "tallied" ? "See result" : "View"}
          </Button>
        ),
    },
  ];

  return (
    <AuthGuard resourceDef={{ service: "core", validRoles: [] }} showSidebar>
      <Container fluid>
        <Title>Funding Votes</Title>
        <Text size="sm" c="dimmed" mb="md">
          Vote on funding requests. Click a request to vote or see its result.
        </Text>
        {error ? (
          <Alert color="red" icon={<IconAlertCircle />} title="Error">
            {error}
          </Alert>
        ) : rows === null ? (
          <Loader size={32} />
        ) : rows.length === 0 ? (
          <Text c="dimmed">There are no funding votes right now.</Text>
        ) : (
          <ResponsiveTable
            data={rows}
            columns={columns}
            keyExtractor={(row) => row.vote.voteId}
            onRowClick={open}
            testIdPrefix="funding-vote-row"
          />
        )}
      </Container>
    </AuthGuard>
  );
};
