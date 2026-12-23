import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Accordion,
  Alert,
  Button,
  Container,
  Group,
  Loader,
  Modal,
  MultiSelect,
  Pill,
  Stack,
  Select,
  Text,
  Checkbox,
  NumberInput,
  TextInput,
  Textarea,
  Title,
} from "@mantine/core";
import { IconAlertCircle, IconEye } from "@tabler/icons-react";
import { useNavigate } from "react-router-dom";
import {
  maxVotingOrganizations,
  type FundingVoteOrganizationId,
  type FundingVoteOrganizationOption,
} from "@common/types/fundingVote";
import { AuthGuard } from "@ui/components/AuthGuard";
import { Column, ResponsiveTable } from "@ui/components/ResponsiveTable";
import { fundingVoteManagerRoles } from "./config";
import { useFundingVoteApi } from "./useFundingVoteApi";
import { FundingVote } from "./types";
import {
  compareFundingVotesByTime,
  errorMessage,
  formatVoteClosingTime,
  orgName,
  StatusBadge,
} from "./shared";

export const FundingVoteManagePage: React.FC = () => {
  const navigate = useNavigate();
  const api = useFundingVoteApi();
  const [votes, setVotes] = useState<FundingVote[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const latestLoad = useRef(0);
  const [pending, setPending] = useState<FundingVote | null>(null);
  const [working, setWorking] = useState(false);
  const [resetVote, setResetVote] = useState<FundingVote | null>(null);
  const [resetOrg, setResetOrg] = useState<FundingVoteOrganizationId | null>(
    null,
  );
  const [creating, setCreating] = useState(false);
  const [restartingVote, setRestartingVote] = useState<FundingVote | null>(
    null,
  );
  const [createError, setCreateError] = useState<string | null>(null);
  const [creationVoteId, setCreationVoteId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [organizationOptions, setOrganizationOptions] = useState<
    FundingVoteOrganizationOption[] | null
  >(null);
  const [organizations, setOrganizations] = useState<
    FundingVoteOrganizationId[]
  >([]);
  const [numerator, setNumerator] = useState<number | string>(1);
  const [denominator, setDenominator] = useState<number | string>(2);
  const [deadline, setDeadline] = useState("");
  const [inclusive, setInclusive] = useState(false);
  const [zeroPass, setZeroPass] = useState(false);

  const load = useCallback(async () => {
    const id = ++latestLoad.current;
    try {
      const nextVotes = await api.listVotes();
      if (id === latestLoad.current) {
        setVotes(nextVotes);
        setLoadError(null);
      }
    } catch (error) {
      if (id === latestLoad.current) {
        setLoadError(errorMessage(error));
      }
    }
  }, [api]);

  useEffect(() => {
    void load();
    const timer = setInterval(load, 10_000);
    return () => {
      clearInterval(timer);
      latestLoad.current++;
    };
  }, [load]);

  useEffect(() => {
    if (!creating || restartingVote) {
      return;
    }
    let active = true;
    void api.listEligibleOrganizations().then(
      (options) => {
        if (active) {
          setOrganizationOptions(options);
        }
      },
      (error: unknown) => {
        if (active) {
          setOrganizationOptions([]);
          setCreateError(errorMessage(error));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [api, creating, restartingVote]);

  const openCreation = (previous: FundingVote | null = null) => {
    setRestartingVote(previous);
    if (!previous) {
      setCreationVoteId(crypto.randomUUID());
    }
    setTitle("");
    setDescription("");
    setOrganizationOptions(null);
    setOrganizations([]);
    setNumerator(1);
    setDenominator(2);
    setDeadline("");
    setInclusive(false);
    setZeroPass(false);
    setCreateError(null);
    setCreating(true);
  };

  const create = async () => {
    setWorking(true);
    setCreateError(null);
    try {
      const cutoff = deadline ? new Date(deadline).toISOString() : null;
      if (restartingVote) {
        await api.restartVote(restartingVote.voteId, cutoff);
      } else {
        await api.createVote({
          voteId: creationVoteId,
          title: title.trim(),
          description: description.trim() || undefined,
          organizations,
          rule: {
            numerator: Number(numerator),
            denominator: Number(denominator),
            inclusive,
            zeroPass,
          },
          deadline: cutoff,
        });
      }
      setCreating(false);
      await load();
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setWorking(false);
    }
  };

  const open = async (id: string) => {
    setWorking(true);
    setActionError(null);
    try {
      await api.openVote(id);
      await load();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setWorking(false);
    }
  };

  const runPending = async () => {
    if (!pending) {
      return;
    }
    setWorking(true);
    setActionError(null);
    try {
      await api.closeVote(pending.voteId);
      await load();
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setPending(null);
      setWorking(false);
    }
  };

  const resetRegistration = async () => {
    if (!resetVote || !resetOrg) {
      return;
    }
    setWorking(true);
    setActionError(null);
    try {
      await api.resetRegistration(resetVote.voteId, resetOrg);
      setResetVote(null);
      setResetOrg(null);
      await load();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setWorking(false);
    }
  };

  const error = actionError ?? loadError;
  const restartedIds = new Set(votes?.map((vote) => vote.restartedFrom));
  const organizationChoices = (organizationOptions ?? [])
    .map(({ orgId }) => ({ value: orgId, label: orgName(orgId) }))
    .sort((first, second) => first.label.localeCompare(second.label));
  const representedOrganizations = (organizationOptions ?? [])
    .filter(({ canRepresent }) => canRepresent)
    .map(({ orgId }) => orgName(orgId));

  const columns: Column<FundingVote>[] = [
    {
      key: "title",
      label: "Vote Title",
      isPrimaryColumn: true,
      render: (vote) => (
        <Group gap="xs">
          <Text style={{ overflowWrap: "anywhere" }}>{vote.title}</Text>
          <StatusBadge vote={vote} />
        </Group>
      ),
    },
    {
      key: "orgs",
      label: "Voters",
      render: (vote) => `${vote.organizations.length} orgs`,
    },
    {
      key: "closes",
      label: "Closes",
      render: formatVoteClosingTime,
    },
    {
      key: "actions",
      label: "Actions",
      hideMobileLabel: true,
      render: (vote) => (
        <Group gap="xs" wrap="nowrap">
          {(vote.stage === "registration" || vote.stage === "preparing") && (
            <Button
              size="xs"
              disabled={working}
              onClick={() => void open(vote.voteId)}
            >
              {vote.stage === "registration"
                ? "Open Voting"
                : "Retry Preparation"}
            </Button>
          )}
          {vote.stage === "registration" && (
            <Button
              size="xs"
              variant="default"
              onClick={() => {
                setResetOrg(null);
                setResetVote(vote);
              }}
            >
              Reset Credential
            </Button>
          )}
          {vote.stage === "expired" && !restartedIds.has(vote.voteId) && (
            <Button
              size="xs"
              disabled={working}
              onClick={() => openCreation(vote)}
            >
              Restart Vote
            </Button>
          )}
          {(vote.stage === "open" || vote.stage === "closed") && (
            <Button
              size="xs"
              color="red"
              disabled={working}
              onClick={() => setPending(vote)}
            >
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
        <Group justify="space-between">
          <Title>Manage Funding Votes</Title>
          <Button disabled={working} onClick={() => openCreation()}>
            Create Vote
          </Button>
        </Group>
        <Text size="sm" c="dimmed">
          Ending a vote counts the ballots and publishes the result.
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
            data={[...votes].sort(compareFundingVotesByTime)}
            columns={columns}
            keyExtractor={(vote) => vote.voteId}
            testIdPrefix="manage-funding-vote-row"
          />
        )}

        <Modal
          opened={creating}
          onClose={() => !working && setCreating(false)}
          title={
            restartingVote ? "Restart funding vote" : "Create funding vote"
          }
        >
          <Stack>
            {restartingVote ? (
              <Text>
                {restartingVote.title} will open a new registration.
                Organizations must register again.
              </Text>
            ) : (
              <>
                <TextInput
                  label="Vote Title"
                  required
                  value={title}
                  onChange={(event) => setTitle(event.currentTarget.value)}
                />
                <Textarea
                  label="Description (optional)"
                  value={description}
                  onChange={(event) =>
                    setDescription(event.currentTarget.value)
                  }
                />
                <MultiSelect<FundingVoteOrganizationId>
                  label="Participating organizations"
                  description={
                    representedOrganizations.length > 0
                      ? `You can represent: ${representedOrganizations.join(", ")}`
                      : undefined
                  }
                  placeholder={
                    organizationOptions === null
                      ? "Loading organizations…"
                      : organizations.length === 0
                        ? "Select organizations"
                        : undefined
                  }
                  nothingFoundMessage="No eligible organizations found."
                  data={organizationChoices}
                  value={organizations}
                  onChange={setOrganizations}
                  disabled={organizationOptions === null || working}
                  maxValues={maxVotingOrganizations}
                  comboboxProps={{ withinPortal: false }}
                  required
                  searchable
                  renderPill={({ option, onRemove, disabled }) => (
                    <Pill
                      radius="xs"
                      withRemoveButton
                      onRemove={onRemove}
                      disabled={disabled}
                      removeButtonProps={{
                        "aria-hidden": false,
                        "aria-label": `Remove ${option.label}`,
                        disabled,
                        tabIndex: 0,
                      }}
                      styles={{
                        root: {
                          paddingInlineStart: 0,
                          paddingInlineEnd: "0.8em",
                        },
                        remove: {
                          order: -1,
                          marginInlineStart: 0,
                          marginInlineEnd: "var(--mantine-spacing-xs)",
                        },
                      }}
                    >
                      {option.label}
                    </Pill>
                  )}
                />
              </>
            )}
            <TextInput
              label="Cutoff (optional, local time)"
              type="datetime-local"
              value={deadline}
              onChange={(event) => setDeadline(event.currentTarget.value)}
            />
            {!restartingVote && (
              <Accordion variant="contained">
                <Accordion.Item value="rule">
                  <Accordion.Control>Passing rule</Accordion.Control>
                  <Accordion.Panel>
                    <Stack>
                      <Group grow>
                        <NumberInput
                          label="Numerator"
                          value={numerator}
                          min={0}
                          max={10000}
                          allowDecimal={false}
                          onChange={setNumerator}
                        />
                        <NumberInput
                          label="Denominator"
                          value={denominator}
                          min={1}
                          max={10000}
                          allowDecimal={false}
                          onChange={setDenominator}
                        />
                      </Group>
                      <Checkbox
                        label="Allow a tie at the threshold"
                        checked={inclusive}
                        onChange={(event) =>
                          setInclusive(event.currentTarget.checked)
                        }
                      />
                      <Checkbox
                        label="Pass if all organizations abstain"
                        checked={zeroPass}
                        onChange={(event) =>
                          setZeroPass(event.currentTarget.checked)
                        }
                      />
                    </Stack>
                  </Accordion.Panel>
                </Accordion.Item>
              </Accordion>
            )}
            {createError && <Alert color="red">{createError}</Alert>}
            <Button
              loading={working}
              disabled={
                !restartingVote &&
                (!title.trim() || !denominator || organizations.length === 0)
              }
              onClick={() => void create()}
            >
              Start Registration
            </Button>
          </Stack>
        </Modal>

        <Modal
          opened={resetVote !== null}
          onClose={() => !working && setResetVote(null)}
          title="Reset a voting credential"
        >
          <Stack>
            <Text>
              The organization's representative can register again before voting
              opens.
            </Text>
            <Select
              label="Organization"
              data={resetVote?.organizations.map((org) => ({
                value: org,
                label: orgName(org),
              }))}
              value={resetOrg}
              onChange={(value) =>
                setResetOrg(value as FundingVoteOrganizationId | null)
              }
            />
            <Button
              disabled={!resetOrg}
              loading={working}
              onClick={() => void resetRegistration()}
            >
              Reset Credential
            </Button>
          </Stack>
        </Modal>

        <Modal
          opened={pending !== null}
          onClose={() => !working && setPending(null)}
          title="End voting?"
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
