import React, { useEffect, useState } from "react";
import {
  Accordion,
  Alert,
  Anchor,
  Button,
  Card,
  Container,
  FileButton,
  FileInput,
  Group,
  List,
  Loader,
  Modal,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  ThemeIcon,
  Title,
} from "@mantine/core";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconCircleCheck,
  IconCircleMinus,
  IconCircleX,
  IconDownload,
  IconShieldCheck,
  IconThumbDown,
  IconThumbUp,
  IconUpload,
} from "@tabler/icons-react";
import { useNavigate, useParams } from "react-router-dom";
import type { FundingVoteOrganizationId } from "@common/types/fundingVote";
import { AuthGuard } from "@ui/components/AuthGuard";
import { useFundingVoteApi } from "./useFundingVoteApi";
import { verifyFundingVoteFiles } from "./ballotClient";
import {
  AuditReport,
  AuditStepStatus,
  auditStatusMessages,
  BallotChoice,
  FundingVote,
  FundingVoteApi,
  MyBallot,
  ProofOfVote,
} from "./types";
import {
  describeRule,
  describeRuleDetail,
  downloadJson,
  errorMessage,
  formatDateTime,
  HashField,
  orgName,
  parseProof,
  proofFilename,
  StatusBadge,
} from "./shared";

const choiceText: Record<BallotChoice, string> = {
  yes: "Yes",
  no: "No",
  abstain: "Abstain",
};

export const makeProof = (
  vote: FundingVote,
  ballot: MyBallot,
): ProofOfVote => ({
  kind: "acm-funding-vote-proof",
  voteId: vote.voteId,
  title: vote.title,
  fingerprint: vote.fingerprint,
  acknowledgement: ballot.acknowledgement,
});

/* ----------------------------- Voting ----------------------------- */

const VoteDownloads: React.FC<{
  vote: FundingVote;
  api: FundingVoteApi;
  ballot?: MyBallot;
}> = ({ vote, api, ballot }) => {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recordAvailable = vote.stage === "tallied" && Boolean(vote.outcome);

  if (!ballot && !recordAvailable) {
    return null;
  }

  return (
    <Stack gap="sm">
      <Group role="group" aria-label="Vote downloads">
        {ballot && (
          <Button
            leftSection={<IconDownload size={16} />}
            onClick={() => {
              const proof = makeProof(vote, ballot);
              downloadJson(proofFilename(proof), proof);
            }}
          >
            Download proof of vote
          </Button>
        )}
        {recordAvailable && (
          <Button
            variant="default"
            leftSection={<IconDownload size={16} />}
            loading={downloading}
            onClick={async () => {
              setError(null);
              setDownloading(true);
              try {
                await api.downloadPublicRecord(vote.voteId);
              } catch (e) {
                setError(errorMessage(e));
              } finally {
                setDownloading(false);
              }
            }}
          >
            Download public record
          </Button>
        )}
      </Group>
      {error && <Alert color="red">{error}</Alert>}
    </Stack>
  );
};

interface VoteSectionProps {
  vote: FundingVote;
  api: FundingVoteApi;
  eligibleOrgs: FundingVoteOrganizationId[];
  /** Acknowledgements for the user's organizations saved on this device. */
  myBallots: MyBallot[];
  onBallotsChanged: (ballots: MyBallot[]) => void;
  onVoteChanged: (vote: FundingVote) => void;
}

export const VoteSection: React.FC<VoteSectionProps> = ({
  vote,
  api,
  eligibleOrgs,
  myBallots,
  onBallotsChanged,
  onVoteChanged,
}) => {
  const [orgId, setOrgId] = useState<FundingVoteOrganizationId | null>(
    eligibleOrgs.find((o) => !myBallots.some((b) => b.orgId === o)) ??
      eligibleOrgs[0] ??
      null,
  );
  const [choice, setChoice] = useState<BallotChoice | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ballot = myBallots.find((b) => b.orgId === orgId);
  const eligible = orgId !== null && eligibleOrgs.includes(orgId);
  const hasPending = eligible && !ballot && api.hasPendingBallot(vote, orgId);

  useEffect(() => {
    if (
      eligible &&
      vote.stage === "open" &&
      vote.registeredOrgs?.includes(orgId) &&
      !ballot &&
      !hasPending
    ) {
      // A failed preload can be retried when submitting the ballot.
      void api.preloadBallot(vote, orgId).catch(() => {});
    }
  }, [api, ballot, eligible, hasPending, orgId, vote]);

  if (!eligible) {
    return (
      <Stack gap="sm">
        <Text c="dimmed">
          Only leads of participating organizations can cast a ballot.
        </Text>
        <VoteDownloads vote={vote} api={api} />
      </Stack>
    );
  }

  const saveBallot = async (send: () => Promise<MyBallot>) => {
    setSubmitting(true);
    setError(null);
    try {
      const ballot = await send();
      onBallotsChanged([...myBallots, ballot]);
    } catch (e) {
      const latest = await api.getMyBallots(vote).catch(() => myBallots);
      if (latest.some((b) => b.orgId === orgId)) {
        onBallotsChanged(latest);
      } else {
        setError(errorMessage(e));
      }
    } finally {
      setChoice(null);
      setSubmitting(false);
    }
  };

  return (
    <Stack gap={ballot ? "sm" : "md"}>
      {eligibleOrgs.length > 1 && (
        <Select
          label="Voting for"
          data={eligibleOrgs.map((id) => ({
            value: id,
            label: `${orgName(id)}${myBallots.some((b) => b.orgId === id) ? " (already voted)" : ""}`,
          }))}
          value={orgId}
          onChange={(value) =>
            setOrgId(value as FundingVoteOrganizationId | null)
          }
          allowDeselect={false}
          maw={400}
        />
      )}

      {ballot ? (
        <>
          <Alert
            color="green"
            icon={<IconCircleCheck />}
            title="Your vote has been recorded"
          >
            This device saved the receipt for {orgName(ballot.orgId)} on{" "}
            {formatDateTime(ballot.submittedAt)}. Votes can't be changed.
          </Alert>
          <Text size="sm">
            Download your organization's proof of vote and keep it. After the
            result is published, you can upload it here to check the vote was
            counted.
          </Text>
        </>
      ) : hasPending ? (
        <Stack gap="sm">
          <Text>
            This device saved your confirmed ballot. Retry it to recover the
            receipt.
          </Text>
          <Button
            loading={submitting}
            onClick={() =>
              void saveBallot(() => api.recoverBallot(vote.voteId, orgId))
            }
          >
            Recover Vote Receipt
          </Button>
          {error && <Alert color="red">{error}</Alert>}
        </Stack>
      ) : vote.stage === "registration" ? (
        <Stack>
          <Text>
            Register the voting credential for your organization on this device
            before voting opens.
          </Text>
          <Button
            disabled={vote.registeredOrgs?.includes(orgId)}
            loading={submitting}
            onClick={async () => {
              setError(null);
              setSubmitting(true);
              try {
                onVoteChanged(await api.register(vote.voteId, orgId));
              } catch (error) {
                setError(errorMessage(error));
              } finally {
                setSubmitting(false);
              }
            }}
          >
            {vote.registeredOrgs?.includes(orgId)
              ? "Credential registered"
              : "Register this device"}
          </Button>
          {error && <Alert color="red">{error}</Alert>}
        </Stack>
      ) : vote.stage !== "open" ? (
        <Text c="dimmed">
          {vote.stage === "expired"
            ? "This vote expired before it opened."
            : vote.stage === "preparing"
              ? "Voting is being prepared."
              : "Voting has closed."}
        </Text>
      ) : !vote.registeredOrgs?.includes(orgId) ? (
        <Text c="dimmed">
          This organization has no credential registered for this vote.
        </Text>
      ) : (
        <Stack gap="sm">
          <Text fw={500}>
            {eligibleOrgs.length > 1
              ? `How does ${orgName(orgId)} vote?`
              : `Your vote for ${orgName(orgId)}:`}
          </Text>
          <SimpleGrid cols={{ base: 1, xs: 3 }}>
            <Button
              size="xl"
              color="green"
              leftSection={<IconThumbUp />}
              onClick={() => setChoice("yes")}
            >
              Yes
            </Button>
            <Button
              size="xl"
              color="red"
              leftSection={<IconThumbDown />}
              onClick={() => setChoice("no")}
            >
              No
            </Button>
            <Button
              size="xl"
              color="gray"
              variant="light"
              leftSection={<IconCircleMinus />}
              onClick={() => setChoice("abstain")}
            >
              Abstain
            </Button>
          </SimpleGrid>
          {error && (
            <Alert
              color="red"
              icon={<IconAlertCircle />}
              title="Vote not saved"
            >
              {error}
            </Alert>
          )}
        </Stack>
      )}

      <VoteDownloads vote={vote} api={api} ballot={ballot} />

      <Modal
        opened={choice !== null}
        onClose={() => !submitting && setChoice(null)}
        title="Confirm your vote"
        centered
      >
        <Stack>
          <Text size="lg">
            Vote <b>{choice ? choiceText[choice] : ""}</b> on "{vote.title}" for{" "}
            {orgName(orgId)}?
          </Text>
          <Text size="sm" c="dimmed">
            You can't change your vote after submitting.
          </Text>
          <Group justify="flex-end">
            <Button
              variant="default"
              onClick={() => setChoice(null)}
              disabled={submitting}
            >
              Go back
            </Button>
            <Button
              onClick={() =>
                choice &&
                void saveBallot(() =>
                  api.castBallot(vote.voteId, orgId, choice),
                )
              }
              loading={submitting}
            >
              Submit vote
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
};

/* -------------------------- Verification -------------------------- */

const stepStyle: Record<
  AuditStepStatus,
  { color: string; icon: React.ReactNode; text: string }
> = {
  valid: { color: "green", icon: <IconCircleCheck size={16} />, text: "OK" },
  invalid: { color: "red", icon: <IconCircleX size={16} />, text: "Failed" },
  skipped: {
    color: "gray",
    icon: <IconCircleMinus size={16} />,
    text: "Not checked",
  },
};

export const AuditResult: React.FC<{ report: AuditReport }> = ({ report }) => {
  const success = report.status === "SUCCESS";
  const comparison = report.resultComparison;
  const mismatch = comparison && comparison.published !== comparison.recomputed;
  return (
    <Stack gap="sm">
      <Alert
        color={success ? "green" : "red"}
        icon={success ? <IconShieldCheck /> : <IconAlertCircle />}
        title={
          success
            ? report.checkedBallot
              ? "Your vote was counted"
              : "The result is correct"
            : "Check failed"
        }
      >
        {success
          ? "The published result matches the official record."
          : mismatch
            ? "The result from your browser differs from the published result."
            : auditStatusMessages[report.status]}
      </Alert>
      <Accordion variant="contained">
        <Accordion.Item value="steps">
          <Accordion.Control>See each check</Accordion.Control>
          <Accordion.Panel>
            <List spacing="xs" center>
              {report.steps.map((step) => (
                <List.Item
                  key={step.label}
                  icon={
                    <ThemeIcon
                      color={stepStyle[step.status].color}
                      size={22}
                      radius="xl"
                      variant="light"
                    >
                      {stepStyle[step.status].icon}
                    </ThemeIcon>
                  }
                >
                  <Text size="sm">
                    {step.label}:{" "}
                    <Text span c={stepStyle[step.status].color} size="sm">
                      {stepStyle[step.status].text}
                    </Text>
                  </Text>
                </List.Item>
              ))}
            </List>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </Stack>
  );
};

const PublicRecordCheck: React.FC<{ vote: FundingVote }> = ({ vote }) => {
  const [files, setFiles] = useState<File[]>([]);
  const [fingerprint, setFingerprint] = useState("");
  const [report, setReport] = useState<AuditReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const clearResult = () => {
    setReport(null);
    setError(null);
  };

  const check = async () => {
    setChecking(true);
    clearResult();
    try {
      setReport(
        await verifyFundingVoteFiles(
          vote,
          fingerprint.trim().toLowerCase(),
          files,
        ),
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setChecking(false);
    }
  };

  return (
    <Card
      component="section"
      aria-labelledby="recompute-vote-heading"
      withBorder
      p="md"
    >
      <Stack gap="sm">
        <Title order={4} id="recompute-vote-heading">
          Recompute the result
        </Title>
        <Text size="sm" c="dimmed">
          Recalculate the outcome in this browser using the downloaded files.
        </Text>
        <FileInput
          label="Public record files"
          placeholder="Select the four files"
          description="election.json, board.json, capsule.bin, result.json"
          accept=".json,.bin"
          multiple
          clearable
          clearButtonProps={{ "aria-label": "Clear public record files" }}
          disabled={checking}
          value={files}
          onChange={(selected) => {
            setFiles(selected);
            clearResult();
          }}
        />
        <TextInput
          label="Saved vote fingerprint"
          description="Use the fingerprint you saved while voting was open."
          value={fingerprint}
          onChange={(e) => {
            setFingerprint(e.currentTarget.value);
            clearResult();
          }}
          disabled={checking}
          styles={{ input: { fontFamily: "monospace" } }}
        />
        <Group>
          <Button
            variant="light"
            leftSection={<IconShieldCheck size={16} />}
            disabled={!files.length || !fingerprint.trim()}
            loading={checking}
            onClick={check}
          >
            Recompute result
          </Button>
        </Group>
        {error && (
          <Alert color="red" icon={<IconAlertCircle />}>
            {error}
          </Alert>
        )}
        {report?.resultComparison && (
          <SimpleGrid cols={2} spacing="xs">
            <div>
              <Text size="sm" c="dimmed">
                Published result
              </Text>
              <Text fw={500}>
                {report.resultComparison.published === "pass" ? "Pass" : "Fail"}
              </Text>
            </div>
            <div>
              <Text size="sm" c="dimmed">
                Recomputed result
              </Text>
              <Text fw={500}>
                {report.resultComparison.recomputed === "pass"
                  ? "Pass"
                  : "Fail"}
              </Text>
            </div>
          </SimpleGrid>
        )}
        {report && <AuditResult report={report} />}
      </Stack>
    </Card>
  );
};

export const ResultSection: React.FC<{
  vote: FundingVote;
  api: FundingVoteApi;
}> = ({ vote, api }) => {
  const [report, setReport] = useState<AuditReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkMode, setCheckMode] = useState<"proof" | "fingerprint">("proof");
  const [fingerprint, setFingerprint] = useState("");

  if (vote.stage !== "tallied" || !vote.outcome) {
    return (
      <Text c="dimmed">
        {vote.stage === "open"
          ? "The result will show here after voting closes."
          : vote.stage === "expired"
            ? "This vote expired before it opened."
            : "The result will show here once voting is complete."}
      </Text>
    );
  }

  const check = async (
    mode: "proof" | "fingerprint",
    audit: () => Promise<AuditReport>,
  ) => {
    setCheckMode(mode);
    setChecking(true);
    setError(null);
    setReport(null);
    try {
      setReport(await audit());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setChecking(false);
    }
  };

  const checkProofFile = async (file: File | null) => {
    if (!file) {
      return;
    }
    await check("proof", async () => {
      const parsed = parseProof(await file.text());
      if ("error" in parsed) {
        throw new Error(parsed.error);
      }
      if (parsed.proof.voteId !== vote.voteId) {
        throw new Error(
          `That proof is for a different vote ("${parsed.proof.title}"). Open that vote to check it.`,
        );
      }
      return api.audit(
        vote.voteId,
        parsed.proof.fingerprint,
        JSON.stringify(parsed.proof.acknowledgement),
      );
    });
  };

  const feedback = error ? (
    <Alert color="red" icon={<IconAlertCircle />}>
      {error}
    </Alert>
  ) : report ? (
    <AuditResult report={report} />
  ) : null;
  const passed = vote.outcome === "pass";

  return (
    <Stack>
      <Group gap="sm">
        <ThemeIcon
          color={passed ? "green" : "red"}
          size={44}
          radius="xl"
          variant="light"
        >
          {passed ? <IconCircleCheck size={28} /> : <IconCircleX size={28} />}
        </ThemeIcon>
        <div>
          <Title order={3}>{passed ? "Approved" : "Not approved"}</Title>
          <Text size="sm" c="dimmed">
            The proposal {passed ? "passed" : "did not pass"}.
          </Text>
        </div>
      </Group>

      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Card
          component="section"
          aria-labelledby="verify-vote-heading"
          withBorder
          p="md"
        >
          <Stack gap="sm">
            <Title order={4} id="verify-vote-heading">
              Verify your vote
            </Title>
            <Text size="sm" c="dimmed">
              Use your proof of vote to check that your ballot was counted.
            </Text>
            <Group>
              <FileButton
                onChange={checkProofFile}
                accept="application/json,.json"
              >
                {(props) => (
                  <Button
                    {...props}
                    leftSection={<IconUpload size={16} />}
                    loading={checking}
                  >
                    Upload proof of vote
                  </Button>
                )}
              </FileButton>
            </Group>
            {checkMode === "proof" && feedback}
          </Stack>
        </Card>
        <PublicRecordCheck vote={vote} />
      </SimpleGrid>
      <Accordion variant="contained" mt="md">
        <Accordion.Item value="advanced">
          <Accordion.Control>
            Didn't vote? Verify the result another way
          </Accordion.Control>
          <Accordion.Panel>
            <Stack gap="sm">
              <TextInput
                label="Vote fingerprint"
                description="Paste the fingerprint you copied from this page while voting was open."
                value={fingerprint}
                onChange={(e) => setFingerprint(e.currentTarget.value)}
                styles={{ input: { fontFamily: "monospace" } }}
              />
              <Group>
                <Button
                  variant="light"
                  leftSection={<IconShieldCheck size={16} />}
                  disabled={!fingerprint.trim()}
                  loading={checking}
                  onClick={() =>
                    check("fingerprint", () =>
                      api.audit(vote.voteId, fingerprint),
                    )
                  }
                >
                  Verify result
                </Button>
              </Group>
              {checkMode === "fingerprint" && feedback}
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </Stack>
  );
};

/* ------------------------------ Page ------------------------------ */

export const FundingVoteDetailPage: React.FC = () => {
  const { voteId } = useParams();
  const navigate = useNavigate();
  const api = useFundingVoteApi();
  const [vote, setVote] = useState<FundingVote | null>(null);
  const [myBallots, setMyBallots] = useState<MyBallot[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!voteId) {
      return;
    }
    let cancelled = false;
    const refresh = () =>
      api
        .getVote(voteId)
        .then(async (v) => {
          const ballots = await api.getMyBallots(v);
          if (!cancelled) {
            setVote(v);
            setMyBallots(ballots);
            setError(null);
          }
        })
        .catch((e) => !cancelled && setError(errorMessage(e)));
    void refresh();
    const timer = setInterval(refresh, 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [api, voteId]);

  const eligibleOrgs = vote?.eligibleOrgs ?? [];

  return (
    <AuthGuard resourceDef={{ service: "core", validRoles: [] }} showSidebar>
      <Container size="md">
        <Anchor
          component="button"
          onClick={() => navigate("/fundingVote")}
          mb="md"
        >
          <Group gap={4}>
            <IconArrowLeft size={16} />
            All funding votes
          </Group>
        </Anchor>
        {error ? (
          <Alert color="red" icon={<IconAlertCircle />} title="Error">
            {error}
          </Alert>
        ) : !vote ? (
          <Loader size={32} />
        ) : (
          <Stack gap="lg">
            <Stack gap={4}>
              <Group gap="sm">
                <Title style={{ overflowWrap: "anywhere" }}>{vote.title}</Title>
                <StatusBadge vote={vote} />
              </Group>
              {vote.description && (
                <Text
                  style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                >
                  {vote.description}
                </Text>
              )}
              <Text size="sm" c="dimmed">
                {vote.stage === "open"
                  ? vote.deadline
                    ? `Voting closes ${formatDateTime(vote.deadline)}.`
                    : "Voting is open until an admin closes it."
                  : vote.stage === "expired"
                    ? "Voting expired before opening."
                    : vote.stage === "registration" ||
                        vote.stage === "preparing"
                      ? "Voting has not opened yet."
                      : "Voting is closed."}{" "}
                {describeRule(vote.rule)}
              </Text>
            </Stack>

            <Card withBorder padding="lg">
              <Title order={3} mb="md">
                Vote
              </Title>
              <VoteSection
                key={`${vote.voteId}:${eligibleOrgs.join(",")}`}
                vote={vote}
                api={api}
                eligibleOrgs={eligibleOrgs}
                myBallots={myBallots}
                onBallotsChanged={setMyBallots}
                onVoteChanged={setVote}
              />
            </Card>

            <Card withBorder padding="lg">
              <Title order={3} mb="md">
                Result
              </Title>
              <ResultSection key={vote.voteId} vote={vote} api={api} />
            </Card>

            <Accordion variant="contained">
              <Accordion.Item value="details">
                <Accordion.Control>Vote details</Accordion.Control>
                <Accordion.Panel>
                  <Stack gap="sm">
                    <Text size="sm">{describeRuleDetail(vote.rule)}</Text>
                    <Text size="sm">
                      Participating organizations:{" "}
                      {vote.organizations.map(orgName).join(", ")}
                    </Text>
                    <Text size="sm">
                      Created {formatDateTime(vote.createdAt)} by{" "}
                      {vote.createdBy}
                    </Text>
                    {vote.fingerprint && (
                      <HashField
                        label="Vote fingerprint"
                        value={vote.fingerprint}
                        description="A unique ID for this vote. Your proof of vote already includes it. If you aren't voting but want to verify the result later, copy it now."
                      />
                    )}
                  </Stack>
                </Accordion.Panel>
              </Accordion.Item>
            </Accordion>
          </Stack>
        )}
      </Container>
    </AuthGuard>
  );
};
