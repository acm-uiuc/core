import * as z from "zod/v4";
import { illinoisSemesterId, OrgUniqueId, requestEditDiff } from "./generic.js";

export enum FundingRequestStatus {
  SUBMITTED = "submitted",
  NEEDS_UPDATE = "needs_update",
  APPROVED = "approved",
  DENIED = "denied",
  PAID = "paid",
  EDITED = "edited",
  WITHDRAWN = "withdrawn",
}

export const fundingRequestListQuery = z.object({
  semesterId: illinoisSemesterId,
});

export const fundingRequestListItem = z.object({
  requestId: z.string(),
  semesterId: illinoisSemesterId,
  orgId: OrgUniqueId,
  title: z.string(),
  requestedAmountCents: z.number().int().nonnegative(),
  approvedAmountCents: z.number().int().nonnegative().optional(),
  status: z.enum(FundingRequestStatus),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
});

export const fundingRequestListResponse = z.array(fundingRequestListItem);

export type FundingRequestListItem = z.infer<typeof fundingRequestListItem>;
export type FundingRequestListResponse = z.infer<
  typeof fundingRequestListResponse
>;

export const fundingRequestCreateSchema = z.object({
  semesterId: illinoisSemesterId,
  orgId: OrgUniqueId,
  title: z
    .string()
    .min(2, "Title must have at least 2 characters")
    .max(100, "Title cannot exceed 100 characters"),
  description: z
    .string()
    .min(10, "Description must have at least 10 characters")
    .max(2000, "Description cannot exceed 2000 characters"),
  requestedAmountCents: z
    .number()
    .int("Amount must be a whole number of cents")
    .positive("Amount must be greater than $0"),
});
export type FundingRequestCreate = z.infer<typeof fundingRequestCreateSchema>;

export const fundingRequestPostResponse = z.object({
  id: z.string().min(1),
  status: z.literal(FundingRequestStatus.SUBMITTED),
});
export type FundingRequestPostResponse = z.infer<
  typeof fundingRequestPostResponse
>;

export const formatFundingRequestStatus = (status: FundingRequestStatus) => {
  const text = status.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export const formatCentsAsUsd = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    cents / 100,
  );

export const editableFundingRequestStatuses = [
  FundingRequestStatus.SUBMITTED,
  FundingRequestStatus.NEEDS_UPDATE,
] as const;

export const isEditableFundingRequestStatus = (
  status: FundingRequestStatus | undefined,
): boolean =>
  !!status &&
  (editableFundingRequestStatuses as readonly string[]).includes(status);

export const fundingRequestEditSchema = fundingRequestCreateSchema
  .omit({ semesterId: true, orgId: true })
  .partial()
  .extend({
    reason: z.string().min(1, "Please provide a reason for the edit").max(500),
  });
export type FundingRequestEdit = z.infer<typeof fundingRequestEditSchema>;

export const fundingRequestDetail = fundingRequestListItem.extend({
  description: z.string().optional(),
  updatedAt: z.iso.datetime().optional(),
});
export type FundingRequestDetail = z.infer<typeof fundingRequestDetail>;

export const fundingRequestHistoryEntry = z.object({
  status: z.enum(FundingRequestStatus),
  createdAt: z.iso.datetime(),
  createdBy: z.string(),
  notes: z.string().optional(),
  amountCents: z.number().int().nonnegative().optional(),
  diff: requestEditDiff.optional(),
});
export const fundingRequestHistoryResponse = z.array(
  fundingRequestHistoryEntry,
);
export type FundingRequestHistoryEntry = z.infer<
  typeof fundingRequestHistoryEntry
>;
export type FundingRequestHistoryResponse = z.infer<
  typeof fundingRequestHistoryResponse
>;

export const treasurerFundingRequestStatuses = [
  FundingRequestStatus.APPROVED,
  FundingRequestStatus.DENIED,
  FundingRequestStatus.NEEDS_UPDATE,
  FundingRequestStatus.PAID,
] as const;
export type TreasurerFundingRequestStatus =
  (typeof treasurerFundingRequestStatuses)[number];

export const allowedFundingRequestStatusTransitions: Record<
  FundingRequestStatus,
  readonly TreasurerFundingRequestStatus[]
> = {
  [FundingRequestStatus.SUBMITTED]: [
    FundingRequestStatus.APPROVED,
    FundingRequestStatus.DENIED,
    FundingRequestStatus.NEEDS_UPDATE,
  ],
  [FundingRequestStatus.NEEDS_UPDATE]: [
    FundingRequestStatus.APPROVED,
    FundingRequestStatus.DENIED,
  ],
  [FundingRequestStatus.APPROVED]: [FundingRequestStatus.PAID],
  [FundingRequestStatus.DENIED]: [],
  [FundingRequestStatus.PAID]: [],
  [FundingRequestStatus.EDITED]: [],
  [FundingRequestStatus.WITHDRAWN]: [],
};

export const withdrawableFundingRequestStatuses = [
  FundingRequestStatus.SUBMITTED,
  FundingRequestStatus.NEEDS_UPDATE,
] as const;

export const isWithdrawableFundingRequestStatus = (
  status: FundingRequestStatus | undefined,
): boolean =>
  !!status &&
  (withdrawableFundingRequestStatuses as readonly string[]).includes(status);

export const fundingRequestWithdrawSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, "Please give a reason for withdrawing")
    .max(500, "Reason cannot exceed 500 characters"),
});
export type FundingRequestWithdraw = z.infer<
  typeof fundingRequestWithdrawSchema
>;

export const getNextFundingRequestStatuses = (
  current: FundingRequestStatus,
): readonly TreasurerFundingRequestStatus[] =>
  allowedFundingRequestStatusTransitions[current] ?? [];

export const fundingRequestStatusUpdateSchema = z
  .object({
    status: z.enum(treasurerFundingRequestStatuses),
    notes: z
      .string()
      .trim()
      .min(1, "Please add a note explaining this status change")
      .max(1000, "Notes cannot exceed 1000 characters"),
    approvedAmountCents: z
      .number()
      .int("Amount must be a whole number of cents")
      .positive("Approved amount must be greater than $0")
      .optional(),
  })
  .superRefine((body, ctx) => {
    const approving = body.status === FundingRequestStatus.APPROVED;
    if (approving && body.approvedAmountCents === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["approvedAmountCents"],
        message: "An approved amount is required when approving a request.",
      });
    }
    if (!approving && body.approvedAmountCents !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["approvedAmountCents"],
        message: "An approved amount can only be set when approving.",
      });
    }
  });
export type FundingRequestStatusUpdate = z.infer<
  typeof fundingRequestStatusUpdateSchema
>;
