import { useState } from "react";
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
import { getSemesters } from "@common/semesters";
import {
  FundingRequestCreate,
  fundingRequestCreateSchema,
  FundingRequestPostResponse,
  formatCentsAsUsd,
} from "@common/types/fundingRequest";

interface NewFundingRequestProps {
  createFundingRequest: (
    payload: FundingRequestCreate,
  ) => Promise<FundingRequestPostResponse>;
}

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

const NewFundingRequest: React.FC<NewFundingRequestProps> = ({
  createFundingRequest,
}) => {
  const navigate = useNavigate();
  const semesterOptions = getSemesters();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [noOrgs, setNoOrgs] = useState(false);
  const form = useForm<FormValues>({
    initialValues: emptyValues(semesterOptions[0]?.value ?? null),
    validate: validateFundingRequestForm,
  });

  const handleSubmit = async () => {
    if (isSubmitting) {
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

  if (noOrgs) {
    return (
      <Text c="dimmed" mt="sm">
        You need to be a lead of an organization to create funding requests.
      </Text>
    );
  }

  return (
    <Stack gap="sm" mt="sm">
      <Select
        label="Semester"
        withAsterisk
        data={semesterOptions}
        {...form.getInputProps("semesterId")}
      />
      <ManageableOrgsSelector
        adminRoles={[]}
        label="Organization"
        placeholder="Select the organization requesting money"
        withAsterisk
        value={form.values.orgId}
        onChange={(org) => form.setFieldValue("orgId", org)}
        onOrgsLoaded={(orgs) => {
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

      <Group justify="flex-end" mt="md">
        <Button onClick={handleSubmit} loading={isSubmitting} color="green">
          Submit request
        </Button>
      </Group>
    </Stack>
  );
};

export default NewFundingRequest;
