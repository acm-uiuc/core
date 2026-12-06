import React, { useEffect, useState } from "react";
import {
  Accordion,
  Alert,
  Anchor,
  Button,
  Card,
  Container,
  FileButton,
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
import { OrganizationId } from "@acm-uiuc/js-shared";
import { AuthGuard } from "@ui/components/AuthGuard";
import { useAuth } from "@ui/components/AuthContext";
import { eligibleOrgsFor } from "./config";
import { useFundingVoteApi } from "./useFundingVoteApi";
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
  formatCents,
  formatDateTime,
  HashField,
  orgName,
  parseProof,
  proofFilename,
  publicRecordFilename,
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
  orgId: ballot.orgId,
  fingerprint: vote.fingerprint,
  acknowledgement: ballot.acknowledgement,
});

/* ----------------------------- Voting ----------------------------- */

interface VoteSectionProps {
  vote: FundingVote;
  api: FundingVoteApi;
  eligibleOrgs: OrganizationId[];
  /** Ballots already cast for the user's organizations, by any of their leads. */
  myBallots: MyBallot[];
  currentUser?: string;
  onBallotsChanged: (ballots: MyBallot[]) => void;
}

export const VoteSection: React.FC<VoteSectionProps> = ({
  vote,
  api,
  eligibleOrgs,
  myBallots,
  currentUser,
  onBallotsChanged,
}) => {
  const [orgId, setOrgId] = useState<OrganizationId | null>(
    eligibleOrgs.find((o) => !myBallots.some((b) => b.orgId === o)) ??
      eligibleOrgs[0] ??
      null,
  );
  const [choice, setChoice] = useState<BallotChoice | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (eligibleOrgs.length === 0) {
    return (
      <Text c="dimmed">
        Only leads of the participating organizations can vote on this request.
      </Text>
    );
  }

  const ballot = myBallots.find((b) => b.orgId === orgId);

  const submit = async () => {
    if (!orgId || !choice) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const ballot = await api.castBallot(vote.voteId, orgId, choice);
      onBallotsChanged([...myBallots, ballot]);
    } catch (e) {
      // Another lead of the same org may have voted since this page loaded.
      // If so, show their vote instead of an error.
      const latest = await api.getMyBallots(vote.voteId).catch(() => myBallots);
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
    <Stack>
      {eligibleOrgs.length > 1 && (
        <Select
          label="Voting for"
          data={eligibleOrgs.map((id) => ({
            value: id,
            label: `${orgName(id)}${myBallots.some((b) => b.orgId === id) ? " (already voted)" : ""}`,
          }))}
          value={orgId}
          onChange={(value) => setOrgId(value as OrganizationId | null)}
          allowDeselect={false}
          maw={400}
        />
      )}

      {ballot ? (
        <Stack gap="sm">
          {ballot.submittedBy === currentUser ? (
            <Alert
              color="green"
              icon={<IconCircleCheck />}
              title="Your vote has been recorded"
            >
              You voted for {orgName(ballot.orgId)} on{" "}
              {formatDateTime(ballot.submittedAt)}. Votes can't be changed.
            </Alert>
          ) : (
            <Alert
              color="blue"
              icon={<IconCircleCheck />}
              title="Already voted"
            >
              {orgName(ballot.orgId)} has already voted. Another lead (
              {ballot.submittedBy}) voted for your organization on{" "}
              {formatDateTime(ballot.submittedAt)}. Each organization gets one
              vote, so you can't vote again.
            </Alert>
          )}
          <Text size="sm">
            Download your organization's proof of vote and keep it. After the
            result is published, you can upload it here to check the vote was
            counted.
          </Text>
          <Group>
            <Button
              leftSection={<IconDownload size={16} />}
              onClick={() => {
                const proof = makeProof(vote, ballot);
                downloadJson(proofFilename(proof), proof);
              }}
            >
              Download proof of vote
            </Button>
          </Group>
        </Stack>
      ) : vote.stage !== "open" ? (
        <Text c="dimmed">
          Voting has closed. {orgName(orgId!)} didn't vote, so it counted as
          Abstain.
        </Text>
      ) : (
        <Stack gap="sm">
          <Text fw={500}>
            {eligibleOrgs.length > 1
              ? `How does ${orgName(orgId!)} vote?`
              : `Your vote for ${orgName(orgId!)}:`}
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

      <Modal
        opened={choice !== null}
        onClose={() => !submitting && setChoice(null)}
        title={<Title order={4}>Confirm your vote</Title>}
        centered
      >
        <Stack>
          <Text size="lg">
            Vote <b>{choice ? choiceText[choice] : ""}</b> on "{vote.title}" for{" "}
            {orgId ? orgName(orgId) : ""}?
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
            <Button onClick={submit} loading={submitting}>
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

export const ResultSection: React.FC<{
  vote: FundingVote;
  api: FundingVoteApi;
}> = ({ vote, api }) => {
  const [report, setReport] = useState<AuditReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [fingerprint, setFingerprint] = useState("");

  if (vote.stage !== "tallied" || !vote.outcome) {
    return (
      <Text c="dimmed">
        {vote.stage === "open"
          ? "The result will show here after voting closes."
          : "Voting has closed. The result will show here once the votes are counted."}
      </Text>
    );
  }

  const check = async (fp: string, acknowledgement?: string) => {
    setChecking(true);
    setError(null);
    setReport(null);
    try {
      setReport(await api.audit(vote.voteId, fp, acknowledgement));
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
    const parsed = parseProof(await file.text());
    if ("error" in parsed) {
      setReport(null);
      setError(parsed.error);
      return;
    }
    if (parsed.proof.voteId !== vote.voteId) {
      setReport(null);
      setError(
        `That proof is for a different request ("${parsed.proof.title}"). Open that request to check it.`,
      );
      return;
    }
    await check(
      parsed.proof.fingerprint,
      JSON.stringify(parsed.proof.acknowledgement),
    );
  };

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
            This funding request {passed ? "passed" : "did not pass"} the vote.
          </Text>
        </div>
      </Group>

      <Text fw={500} mt="sm">
        Check that your vote was counted
      </Text>
      <Text size="sm" c="dimmed">
        Upload the proof of vote file you downloaded after voting.
      </Text>
      <Group>
        <FileButton onChange={checkProofFile} accept="application/json,.json">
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
      {error && (
        <Alert color="red" icon={<IconAlertCircle />}>
          {error}
        </Alert>
      )}
      {report && <AuditResult report={report} />}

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
                  onClick={() => check(fingerprint)}
                >
                  Verify result
                </Button>
                <Button
                  variant="default"
                  leftSection={<IconDownload size={16} />}
                  onClick={async () => {
                    try {
                      downloadJson(
                        publicRecordFilename(vote),
                        await api.getPublicRecord(vote.voteId),
                      );
                    } catch (e) {
                      setError(errorMessage(e));
                    }
                  }}
                >
                  Download public record
                </Button>
              </Group>
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </Stack>
  );
};

/* ------------------------------ Page ------------------------------ */

export const FundingVoteDetailPage: React.FC<{ api?: FundingVoteApi }> = ({
  api: injectedApi,
}) => {
  const { voteId } = useParams();
  const navigate = useNavigate();
  const { orgRoles, userData } = useAuth();
  const api = useFundingVoteApi(userData?.email, injectedApi);
  const [vote, setVote] = useState<FundingVote | null>(null);
  const [myBallots, setMyBallots] = useState<MyBallot[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!voteId) {
      return;
    }
    let cancelled = false;
    Promise.all([api.getVote(voteId), api.getMyBallots(voteId)])
      .then(([v, ballots]) => {
        if (!cancelled) {
          setVote(v);
          setMyBallots(ballots);
        }
      })
      .catch((e) => !cancelled && setError(errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [api, voteId]);

  const eligibleOrgs = vote ? eligibleOrgsFor(vote, orgRoles) : [];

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
                <Title>{vote.title}</Title>
                <StatusBadge vote={vote} />
              </Group>
              <Text size="xl" fw={600}>
                {formatCents(vote.amountCents)}{" "}
                <Text span size="md" fw={400} c="dimmed">
                  requested by {orgName(vote.requestingOrg)}
                </Text>
              </Text>
              {vote.description && <Text>{vote.description}</Text>}
              <Text size="sm" c="dimmed">
                {vote.stage === "open"
                  ? vote.deadline
                    ? `Voting closes ${formatDateTime(vote.deadline)}.`
                    : "Voting is open until an admin closes it."
                  : "Voting is closed."}{" "}
                {describeRule(vote.rule)}
              </Text>
            </Stack>

            <Card withBorder padding="lg">
              <Title order={3} mb="md">
                Vote
              </Title>
              <VoteSection
                key={vote.voteId}
                vote={vote}
                api={api}
                eligibleOrgs={eligibleOrgs}
                myBallots={myBallots}
                currentUser={userData?.email}
                onBallotsChanged={setMyBallots}
              />
            </Card>

            <Card withBorder padding="lg">
              <Title order={3} mb="md">
                Result
              </Title>
              <ResultSection vote={vote} api={api} />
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
                    <HashField
                      label="Vote fingerprint"
                      value={vote.fingerprint}
                      description="A unique ID for this vote. Your proof of vote already includes it. If you aren't voting but want to verify the result later, copy it now."
                    />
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
