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
import { Column, ResponsiveTable } from "@ui/components/ResponsiveTable";
import { useFundingVoteApi } from "./useFundingVoteApi";
import { FundingVote } from "./types";
import {
  compareFundingVotesByTime,
  errorMessage,
  formatVoteClosingTime,
  StatusBadge,
} from "./shared";

type VoteState =
  | "voted"
  | "missing-receipt"
  | "pending"
  | "not-eligible"
  | "unavailable";

interface Row {
  vote: FundingVote;
  voteState: VoteState;
}

export const FundingVoteListPage: React.FC = () => {
  const navigate = useNavigate();
  const api = useFundingVoteApi();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const votes = await api.listVotes();
        const ballots = await Promise.all(
          votes.map((v) => api.getMyBallots(v)),
        );
        const result = votes.map((vote, i): Row => {
          const eligible = vote.eligibleOrgs ?? [];
          const mine = ballots[i].filter((b) => eligible.includes(b.orgId));
          let voteState: VoteState = "not-eligible";
          if (eligible.length > 0) {
            if (mine.length === eligible.length) {
              voteState = "voted";
            } else if (vote.stage === "unavailable") {
              voteState = "unavailable";
            } else if (
              vote.stage === "registration" ||
              vote.stage === "preparing" ||
              vote.stage === "expired"
            ) {
              voteState = "pending";
            } else {
              voteState = "missing-receipt";
            }
          }
          return { vote, voteState };
        });
        result.sort((a, b) => compareFundingVotesByTime(a.vote, b.vote));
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
  }, [api]);

  const open = (row: Row) => navigate(`/fundingVote/${row.vote.voteId}`);

  const columns: Column<Row>[] = [
    {
      key: "title",
      label: "Vote Title",
      isPrimaryColumn: true,
      render: ({ vote }) => (
        <Group gap="xs">
          <Text fw={500} style={{ overflowWrap: "anywhere" }}>
            {vote.title}
          </Text>
          <StatusBadge vote={vote} />
        </Group>
      ),
    },
    {
      key: "closes",
      label: "Voting Closes",
      render: ({ vote }) => formatVoteClosingTime(vote),
    },
    {
      key: "yourVote",
      label: "Your Vote",
      render: ({ vote, voteState }) => {
        switch (voteState) {
          case "voted":
            return (
              <Group gap={4} c="green">
                <IconCircleCheck size={16} />
                <Text size="sm">Already voted</Text>
              </Group>
            );
          case "missing-receipt":
            return (
              <Text
                size="sm"
                fw={vote.stage === "open" ? 600 : undefined}
                c={vote.stage === "open" ? "blue" : "dimmed"}
              >
                Missing receipt on this device
              </Text>
            );
          case "pending":
            return (
              <Text size="sm" c="dimmed">
                {vote.stage === "expired"
                  ? "Voting expired"
                  : "Voting has not opened"}
              </Text>
            );
          case "unavailable":
            return (
              <Text size="sm" c="dimmed">
                —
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
        row.vote.stage === "open" && row.voteState === "missing-receipt" ? (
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
          Select a vote to participate or view its result.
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
