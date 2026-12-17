import React from "react";
import {
  Alert,
  Badge,
  Grid,
  Group,
  Paper,
  SimpleGrid,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { IconInfoCircle } from "@tabler/icons-react";
import { NameOptionalUserCard } from "@ui/components/NameOptionalCard";
import { RequestHistoryTimeline } from "@ui/components/RequestHistoryTimeline";
import {
  EditDiffDetails,
  formatDiffValue,
} from "@ui/components/EditDiffDetails";
import { formatChicagoTime } from "@ui/components/UrbanaDateTimePicker";
import {
  FundingRequestDetail,
  FundingRequestEdit,
  FundingRequestHistoryEntry,
  FundingRequestHistoryResponse,
  FundingRequestStatus,
  formatCentsAsUsd,
  formatFundingRequestStatus,
  isEditableFundingRequestStatus,
  isWithdrawableFundingRequestStatus,
} from "@common/types/fundingRequest";
import { WithdrawRequestButton } from "@ui/components/WithdrawRequestButton";
import { formatSemesterId } from "@common/semesters";
import {
  getFundingRequestStatusColor,
  getFundingRequestStatusIcon,
  getOrgName,
} from "./fundingRequestUtils";
import NewFundingRequest from "./NewFundingRequest";

const formatDate = (iso: string) =>
  formatChicagoTime(Math.floor(new Date(iso).getTime() / 1000));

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

const DIFF_FIELD_LABELS: Record<string, string> = {
  title: "Title",
  description: "Description",
  requestedAmountCents: "Amount",
};

const formatFundingDiffValue = (field: string, value: unknown): string =>
  field === "requestedAmountCents" && typeof value === "number"
    ? formatCentsAsUsd(value)
    : formatDiffValue(value);

const historyExtra = (entry: FundingRequestHistoryEntry) => {
  if (entry.status === FundingRequestStatus.EDITED && entry.diff) {
    return (
      <EditDiffDetails
        diff={entry.diff}
        fieldLabels={DIFF_FIELD_LABELS}
        formatValue={formatFundingDiffValue}
      />
    );
  }
  if (entry.amountCents !== undefined) {
    return (
      <Text size="xs" mt={4}>
        Amount: {formatCentsAsUsd(entry.amountCents)}
      </Text>
    );
  }
  return undefined;
};

interface FundingRequestDetailsProps {
  request: FundingRequestDetail;
  history: FundingRequestHistoryResponse;
  onEdit?: (payload: FundingRequestEdit) => Promise<unknown>;
  statusUpdate?: React.ReactNode;
  onWithdraw?: (reason: string) => Promise<void>;
}

const FundingRequestDetails: React.FC<FundingRequestDetailsProps> = ({
  request,
  history,
  onEdit,
  statusUpdate,
  onWithdraw,
}) => (
  <Grid>
    <Grid.Col span={{ base: 12, sm: 8 }}>
      <Stack gap="md">
        <Group justify="space-between" align="center">
          <Group gap="sm" align="center">
            <Title order={2}>{request.title}</Title>
            <Badge color={getFundingRequestStatusColor(request.status)}>
              {formatFundingRequestStatus(request.status)}
            </Badge>
          </Group>
          {onWithdraw && isWithdrawableFundingRequestStatus(request.status) && (
            <WithdrawRequestButton
              onWithdraw={onWithdraw}
              requestNoun="funding request"
            />
          )}
        </Group>
        {onEdit && isEditableFundingRequestStatus(request.status) ? (
          <>
            <Alert
              color="blue"
              variant="light"
              icon={<IconInfoCircle size={16} />}
              title="This request is editable"
            >
              You can edit this funding request until the treasurer approves or
              denies it. After that, the details become read-only.
            </Alert>
            <NewFundingRequest
              initialValues={request}
              editFundingRequest={onEdit}
            />
          </>
        ) : (
          <>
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
                {request.updatedAt &&
                  request.updatedAt !== request.createdAt && (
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
          </>
        )}
        {statusUpdate}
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
            extra: historyExtra(entry),
          }))}
        />
      )}
    </Grid.Col>
  </Grid>
);

export default FundingRequestDetails;
