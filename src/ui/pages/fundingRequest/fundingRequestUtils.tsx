import React from "react";
import {
  IconCash,
  IconCircleCheck,
  IconCircleX,
  IconExclamationCircle,
  IconPencil,
  IconProgressCheck,
  IconQuestionMark,
} from "@tabler/icons-react";
import { Organizations } from "@acm-uiuc/js-shared";
import { FundingRequestStatus } from "@common/types/fundingRequest";

export const getFundingRequestStatusColor = (status: FundingRequestStatus) => {
  switch (status) {
    case FundingRequestStatus.APPROVED:
      return "green";
    case FundingRequestStatus.PAID:
      return "teal";
    case FundingRequestStatus.DENIED:
      return "red";
    case FundingRequestStatus.NEEDS_UPDATE:
      return "yellow";
    case FundingRequestStatus.SUBMITTED:
      return "blue";
    case FundingRequestStatus.WITHDRAWN:
      return "dark";
    default:
      return "gray";
  }
};

export const getFundingRequestStatusIcon = (status: FundingRequestStatus) => {
  const props = { size: 14 };
  switch (status) {
    case FundingRequestStatus.APPROVED:
      return <IconCircleCheck {...props} />;
    case FundingRequestStatus.PAID:
      return <IconCash {...props} />;
    case FundingRequestStatus.DENIED:
      return <IconExclamationCircle {...props} />;
    case FundingRequestStatus.NEEDS_UPDATE:
      return <IconQuestionMark {...props} />;
    case FundingRequestStatus.EDITED:
      return <IconPencil {...props} />;
    case FundingRequestStatus.WITHDRAWN:
      return <IconCircleX {...props} />;
    default:
      return <IconProgressCheck {...props} />;
  }
};

export const getOrgName = (orgId: string) =>
  Organizations[orgId as keyof typeof Organizations]?.name ?? orgId;
