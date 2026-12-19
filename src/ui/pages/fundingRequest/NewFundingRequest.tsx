import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Button,
  Group,
  NumberInput,
  Select,
  Stack,
  Text,
  TextInput,
  Textarea,
} from "@mantine/core";
import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { zod4Resolver as zodResolver } from "mantine-form-zod-resolver";
import { OrganizationId } from "@acm-uiuc/js-shared";
import { ManageableOrgsSelector } from "@ui/components/ManageableOrgsSelector";
import { formatSemesterId, getSemesters } from "@common/semesters";
import {
  FundingRequestCreate,
  fundingRequestCreateSchema,
  FundingRequestDetail,
  FundingRequestEdit,
  fundingRequestEditSchema,
  FundingRequestPostResponse,
  formatCentsAsUsd,
} from "@common/types/fundingRequest";

type NewFundingRequestProps =
  | {
      createFundingRequest: (
        payload: FundingRequestCreate,
      ) => Promise<FundingRequestPostResponse>;
      initialValues?: never;
      editFundingRequest?: never;
    }
  | {
      initialValues: FundingRequestDetail;
      editFundingRequest: (payload: FundingRequestEdit) => Promise<unknown>;
      createFundingRequest?: never;
    };

export interface FormValues {
  semesterId: string | null;
  orgId: OrganizationId | null;
  title: string;
  description: string;
  amountDollars: number | string;
}

const emptyValues = (semesterId: string | null): FormValues => ({
  semesterId,
  orgId: null,
  title: "",
  description: "",
  amountDollars: "",
});

const valuesFromRequest = (request: FundingRequestDetail): FormValues => ({
  semesterId: request.semesterId,
  orgId: request.orgId as OrganizationId,
  title: request.title,
  description: request.description ?? "",
  amountDollars: request.requestedAmountCents / 100,
});

export const buildFundingRequestPayload = (values: FormValues) => ({
  semesterId: values.semesterId,
  orgId: values.orgId,
  title: values.title.trim(),
  description: values.description.trim(),
  requestedAmountCents: Math.round(Number(values.amountDollars) * 100),
});

export const validateFundingRequestForm = (values: FormValues) => {
  const { requestedAmountCents, ...errors } = zodResolver(
    fundingRequestCreateSchema,
  )(buildFundingRequestPayload(values));
  return requestedAmountCents
    ? { ...errors, amountDollars: requestedAmountCents }
    : errors;
};

export const buildFundingRequestEditPayload = (
  original: Pick<
    FundingRequestDetail,
    "title" | "description" | "requestedAmountCents"
  >,
  values: FormValues,
  reason: string,
) => {
  const { title, description, requestedAmountCents } =
    buildFundingRequestPayload(values);
  return {
    ...(title !== original.title && { title }),
    ...(description !== (original.description ?? "") && { description }),
    ...(requestedAmountCents !== original.requestedAmountCents && {
      requestedAmountCents,
    }),
    reason: reason.trim(),
  };
};

const NewFundingRequest: React.FC<NewFundingRequestProps> = ({
  createFundingRequest,
  initialValues,
  editFundingRequest,
}) => {
  const navigate = useNavigate();
  const isEditMode = !!editFundingRequest && !!initialValues;
  const semesterOptions = initialValues
    ? [
        {
          value: initialValues.semesterId,
          label: formatSemesterId(initialValues.semesterId),
        },
      ]
    : getSemesters();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [noOrgs, setNoOrgs] = useState(false);
  const [editReason, setEditReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const form = useForm<FormValues>({
    initialValues: initialValues
      ? valuesFromRequest(initialValues)
      : emptyValues(semesterOptions[0]?.value ?? null),
    validate: validateFundingRequestForm,
  });

  useEffect(() => {
    if (initialValues) {
      form.setValues(valuesFromRequest(initialValues));
      form.resetDirty(valuesFromRequest(initialValues));
    }
  }, [initialValues]);

  const handleCreate = async () => {
    if (!createFundingRequest) {
      return;
    }
    if (form.validate().hasErrors) {
      return;
    }
    const payload: FundingRequestCreate = fundingRequestCreateSchema.parse(
      buildFundingRequestPayload(form.values),
    );

    setIsSubmitting(true);
    try {
      const response = await createFundingRequest(payload);
      notifications.show({
        title: "Funding request submitted!",
        message: `Request for ${formatCentsAsUsd(payload.requestedAmountCents)} sent to the treasurer.`,
      });
      navigate(`/fundingRequests/${response.id}`, {
        state: { justCreated: true },
      });
    } catch (e: any) {
      notifications.show({
        title: "Failed to submit funding request",
        message:
          e?.response?.data?.message ?? "Please try again or contact support.",
        color: "red",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEdit = async () => {
    if (!editFundingRequest || !initialValues) {
      return;
    }
    const built = buildFundingRequestEditPayload(
      initialValues,
      form.values,
      editReason,
    );
    const reasonCheck = fundingRequestEditSchema.shape.reason.safeParse(
      built.reason,
    );
    setReasonError(
      reasonCheck.success ? null : reasonCheck.error.issues[0].message,
    );
    if (form.validate().hasErrors || !reasonCheck.success) {
      return;
    }
    if (Object.keys(built).length === 1) {
      notifications.show({
        title: "Nothing to save",
        message: "Change the title, description or amount first.",
        color: "yellow",
      });
      return;
    }
    const payload: FundingRequestEdit = fundingRequestEditSchema.parse(built);

    setIsSubmitting(true);
    try {
      await editFundingRequest(payload);
      notifications.show({
        title: "Funding request updated!",
        message: "Your changes were saved.",
      });
      setEditReason("");
    } catch (e: any) {
      notifications.show({
        title: "Failed to update funding request",
        message:
          e?.response?.data?.message ?? "Please try again or contact support.",
        color: "red",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    if (isSubmitting) {
      return;
    }
    if (isEditMode) {
      await handleEdit();
    } else {
      await handleCreate();
    }
  };

  if (!initialValues && noOrgs) {
    return (
      <Text c="dimmed" mt="sm">
        You need to be a lead of an organization to create funding requests.
      </Text>
    );
  }

  const lockedFields = !!initialValues;

  return (
    <Stack gap="sm" mt="sm">
      <Select
        label="Semester"
        withAsterisk
        data={semesterOptions}
        disabled={lockedFields}
        {...form.getInputProps("semesterId")}
      />
      <ManageableOrgsSelector
        adminRoles={[]}
        showAllOrgs={lockedFields}
        disabled={lockedFields}
        label="Organization"
        placeholder="Select the organization requesting money"
        withAsterisk
        value={form.values.orgId}
        onChange={(org) => form.setFieldValue("orgId", org)}
        onOrgsLoaded={(orgs) => {
          if (lockedFields) {
            return;
          }
          setNoOrgs(orgs.length === 0);
          if (orgs.length === 1) {
            form.setFieldValue("orgId", orgs[0]);
          }
        }}
      />
      <TextInput
        label="Title"
        withAsterisk
        placeholder="Hackathon pizza"
        {...form.getInputProps("title")}
      />
      <Textarea
        label="Description"
        description="What the money is for and why."
        withAsterisk
        autosize
        minRows={3}
        {...form.getInputProps("description")}
      />
      <NumberInput
        label="Amount (USD)"
        withAsterisk
        prefix="$"
        min={0}
        decimalScale={2}
        fixedDecimalScale
        thousandSeparator=","
        {...form.getInputProps("amountDollars")}
      />
      {isEditMode && (
        <Textarea
          label="Reason for edit"
          description="Saved in the request's history for the treasurer to see."
          withAsterisk
          autosize
          minRows={2}
          maxLength={500}
          value={editReason}
          error={reasonError}
          onChange={(e) => {
            setEditReason(e.currentTarget.value);
            setReasonError(null);
          }}
        />
      )}

      <Group justify="flex-end" mt="md">
        <Button
          onClick={handleSubmit}
          loading={isSubmitting}
          color="green"
          disabled={isEditMode && !form.isDirty()}
        >
          {isEditMode ? "Save changes" : "Submit request"}
        </Button>
      </Group>
    </Stack>
  );
};

export default NewFundingRequest;
