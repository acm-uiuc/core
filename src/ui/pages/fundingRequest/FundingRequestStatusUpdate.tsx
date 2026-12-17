import React, { useState } from "react";
import { NumberInput } from "@mantine/core";
import { RequestStatusUpdateForm } from "@ui/components/RequestStatusUpdateForm";
import {
  FundingRequestDetail,
  FundingRequestStatus,
  FundingRequestStatusUpdate as StatusUpdatePayload,
  TreasurerFundingRequestStatus,
  formatCentsAsUsd,
  formatFundingRequestStatus,
  getNextFundingRequestStatuses,
} from "@common/types/fundingRequest";

interface FundingRequestStatusUpdateProps {
  request: FundingRequestDetail;
  onUpdateStatus: (payload: StatusUpdatePayload) => Promise<void>;
}

const toCents = (dollars: number) => Math.round(dollars * 100);

const FundingRequestStatusUpdate: React.FC<FundingRequestStatusUpdateProps> = ({
  request,
  onUpdateStatus,
}) => {
  const maxDollars = request.requestedAmountCents / 100;
  const [approvedDollars, setApprovedDollars] = useState<number | string>(
    maxDollars,
  );

  const amountError = (() => {
    if (typeof approvedDollars !== "number") {
      return "Enter the approved amount";
    }
    if (approvedDollars <= 0) {
      return "Approved amount must be greater than $0";
    }
    if (toCents(approvedDollars) > request.requestedAmountCents) {
      return `Can't be more than the ${formatCentsAsUsd(request.requestedAmountCents)} requested`;
    }
    return undefined;
  })();

  return (
    <RequestStatusUpdateForm
      statusOptions={getNextFundingRequestStatuses(request.status).map(
        (status) => ({
          value: status,
          label: formatFundingRequestStatus(status),
        }),
      )}
      notesPlaceholder="Explain the decision, or what the requester needs to change."
      finalizedMessage="This funding request has been finalized. No status updates can be made."
      extraFieldsValid={(status) =>
        status !== FundingRequestStatus.APPROVED || !amountError
      }
      renderExtraFields={(status) =>
        status === FundingRequestStatus.APPROVED ? (
          <NumberInput
            label="Approved Amount"
            withAsterisk
            description={`Up to the ${formatCentsAsUsd(request.requestedAmountCents)} requested.`}
            prefix="$"
            decimalScale={2}
            fixedDecimalScale
            thousandSeparator=","
            min={0}
            max={maxDollars}
            clampBehavior="none"
            value={approvedDollars}
            onChange={setApprovedDollars}
            error={amountError}
          />
        ) : null
      }
      onSubmit={async ({ status, notes }) => {
        const approving = status === FundingRequestStatus.APPROVED;
        await onUpdateStatus({
          status: status as TreasurerFundingRequestStatus,
          notes,
          ...(approving
            ? { approvedAmountCents: toCents(approvedDollars as number) }
            : {}),
        });
      }}
    />
  );
};

export default FundingRequestStatusUpdate;
