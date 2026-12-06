import React, { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Container,
  Group,
  Loader,
  Modal,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { IconAlertCircle, IconEye } from "@tabler/icons-react";
import { useNavigate } from "react-router-dom";
import { AuthGuard } from "@ui/components/AuthGuard";
import { useAuth } from "@ui/components/AuthContext";
import { Column, ResponsiveTable } from "@ui/components/ResponsiveTable";
import { fundingVoteManagerRoles } from "./config";
import { useFundingVoteApi } from "./useFundingVoteApi";
import { FundingVote, FundingVoteApi } from "./types";
import {
  errorMessage,
  formatCents,
  formatDateTime,
  orgName,
  StatusBadge,
} from "./shared";

type PendingAction = FundingVote | null;

export const FundingVoteManagePage: React.FC<{ api?: FundingVoteApi }> = ({
  api: injectedApi,
}) => {
  const navigate = useNavigate();
  const { userData } = useAuth();
  const api = useFundingVoteApi(userData?.email, injectedApi);
  const [votes, setVotes] = useState<FundingVote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [working, setWorking] = useState(false);

  const load = async () => {
    try {
      setVotes(await api.listVotes());
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  useEffect(() => {
    load();
  }, [api]);

  const runPending = async () => {
    if (!pending) {
      return;
    }
    setWorking(true);
    setError(null);
    try {
      // Ending a vote freezes the ballots, then counts them and publishes the result.
      // (A vote can be "closed" but uncounted only if a previous attempt failed partway.)
      if (pending.stage === "open") {
        await api.closeVote(pending.voteId);
      }
      await api.tallyVote(pending.voteId);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(null);
      setWorking(false);
    }
  };

  const columns: Column<FundingVote>[] = [
    {
      key: "title",
      label: "Funding Request",
      isPrimaryColumn: true,
      render: (vote) => (
        <Group gap="xs">
          <Text>{vote.title}</Text>
          <StatusBadge vote={vote} />
        </Group>
      ),
    },
    {
      key: "requestingOrg",
      label: "Requested By",
      render: (vote) => orgName(vote.requestingOrg),
    },
    {
      key: "amount",
      label: "Amount",
      render: (vote) => formatCents(vote.amountCents),
    },
    {
      key: "orgs",
      label: "Voters",
      render: (vote) => `${vote.organizations.length} orgs`,
    },
    {
      key: "closes",
      label: "Closes",
      render: (vote) =>
        vote.stage !== "open"
          ? "Closed"
          : vote.deadline
            ? formatDateTime(vote.deadline)
            : "Manually",
    },
    {
      key: "actions",
      label: "Actions",
      hideMobileLabel: true,
      render: (vote) => (
        <Group gap="xs" wrap="nowrap">
          {vote.stage !== "tallied" && (
            <Button size="xs" color="red" onClick={() => setPending(vote)}>
              End Voting
            </Button>
          )}
          <Button
            size="xs"
            variant="subtle"
            leftSection={<IconEye size={14} />}
            onClick={() => navigate(`/fundingVote/${vote.voteId}`)}
          >
            View
          </Button>
        </Group>
      ),
    },
  ];

  return (
    <AuthGuard
      resourceDef={{ service: "core", validRoles: fundingVoteManagerRoles }}
      showSidebar
    >
      <Container fluid>
        <Title>Manage Funding Votes</Title>
        <Text size="sm" c="dimmed">
          End voting on funding requests. Ending a vote counts the votes and
          publishes the result.
        </Text>
        {error && (
          <Alert color="red" icon={<IconAlertCircle />} my="md">
            {error}
          </Alert>
        )}
        {votes === null ? (
          !error && <Loader size={32} />
        ) : votes.length === 0 ? (
          <Text c="dimmed">No funding votes yet.</Text>
        ) : (
          <ResponsiveTable
            data={[...votes].sort(
              (a, b) =>
                Number(b.stage === "open") - Number(a.stage === "open") ||
                b.createdAt.localeCompare(a.createdAt),
            )}
            columns={columns}
            keyExtractor={(vote) => vote.voteId}
            testIdPrefix="manage-funding-vote-row"
          />
        )}

        <Modal
          opened={pending !== null}
          onClose={() => !working && setPending(null)}
          title={<Title order={4}>End voting?</Title>}
          centered
        >
          <Stack>
            <Text>
              No more votes will be accepted for "{pending?.title}".
              Organizations that haven't voted will count as Abstain. The votes
              are then counted and the result is published. This can't be
              undone.
            </Text>
            <Group justify="flex-end">
              <Button
                variant="default"
                onClick={() => setPending(null)}
                disabled={working}
              >
                Cancel
              </Button>
              <Button color="red" onClick={runPending} loading={working}>
                End Voting
              </Button>
            </Group>
          </Stack>
        </Modal>
      </Container>
    </AuthGuard>
  );
};
