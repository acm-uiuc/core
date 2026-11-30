import React from "react";
import {
  Badge,
  Grid,
  Group,
  Paper,
  SimpleGrid,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { NameOptionalUserCard } from "@ui/components/NameOptionalCard";
import { RequestHistoryTimeline } from "@ui/components/RequestHistoryTimeline";
import {
  FundingRequestDetail,
  FundingRequestHistoryResponse,
  formatCentsAsUsd,
  formatFundingRequestStatus,
} from "@common/types/fundingRequest";
import { formatSemesterId } from "@common/semesters";
import {
  getFundingRequestStatusColor,
  getFundingRequestStatusIcon,
  getOrgName,
} from "./fundingRequestUtils";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "America/Chicago",
  });

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <div>
    <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
      {label}
    </Text>
    {typeof children === "string" ? <Text>{children}</Text> : children}
  </div>
);

interface FundingRequestDetailsProps {
  request: FundingRequestDetail;
  history: FundingRequestHistoryResponse;
}

const FundingRequestDetails: React.FC<FundingRequestDetailsProps> = ({
  request,
  history,
}) => (
  <Grid>
    <Grid.Col span={{ base: 12, sm: 8 }}>
      <Stack gap="md">
        <Group gap="sm" align="center">
          <Title order={2}>{request.title}</Title>
          <Badge color={getFundingRequestStatusColor(request.status)}>
            {formatFundingRequestStatus(request.status)}
          </Badge>
        </Group>
        <Paper withBorder p="md" radius="md">
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="md">
            <Field label="Organization">{getOrgName(request.orgId)}</Field>
            <Field label="Semester">
              {formatSemesterId(request.semesterId)}
            </Field>
            <Field label="Amount requested">
              {formatCentsAsUsd(request.requestedAmountCents)}
            </Field>
            <Field label="Amount approved">
              {request.approvedAmountCents === undefined
                ? "Not approved yet"
                : formatCentsAsUsd(request.approvedAmountCents)}
            </Field>
            <Field label="Submitted by">
              <NameOptionalUserCard email={request.createdBy} />
            </Field>
            <Field label="Created">{formatDate(request.createdAt)}</Field>
            {request.updatedAt && request.updatedAt !== request.createdAt && (
              <Field label="Last updated">
                {formatDate(request.updatedAt)}
              </Field>
            )}
          </SimpleGrid>
        </Paper>
        <Paper withBorder p="md" radius="md">
          <Field label="Description">
            <Text style={{ whiteSpace: "pre-wrap" }}>
              {request.description || "No description provided."}
            </Text>
          </Field>
        </Paper>
      </Stack>
    </Grid.Col>
    <Grid.Col span={{ base: 12, sm: 4 }}>
      <Title order={4} mb="sm">
        History
      </Title>
      {history.length === 0 ? (
        <Text c="dimmed" size="sm">
          No history yet.
        </Text>
      ) : (
        <RequestHistoryTimeline
          items={history.map((entry) => ({
            key: `${entry.createdAt}#${entry.status}`,
            label: formatFundingRequestStatus(entry.status),
            color: getFundingRequestStatusColor(entry.status),
            icon: getFundingRequestStatusIcon(entry.status),
            createdBy: entry.createdBy,
            createdAt: entry.createdAt,
            notes: entry.notes,
            extra:
              entry.amountCents === undefined ? undefined : (
                <Text size="xs" mt={4}>
                  Amount: {formatCentsAsUsd(entry.amountCents)}
                </Text>
              ),
          }))}
        />
      )}
    </Grid.Col>
  </Grid>
);

export default FundingRequestDetails;
