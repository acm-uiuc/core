import React, { useState } from "react";
import {
  Button,
  Group,
  Loader,
  Select,
  Stack,
  Text,
  Textarea,
  Title,
} from "@mantine/core";

export interface StatusOption {
  value: string;
  label: string;
}

interface RequestStatusUpdateFormProps {
  statusOptions: StatusOption[];
  onSubmit: (values: { status: string; notes: string }) => Promise<void>;
  renderExtraFields?: (status: string) => React.ReactNode;
  extraFieldsValid?: (status: string) => boolean;
  notesPlaceholder?: string;
  finalizedMessage?: string;
}

export const RequestStatusUpdateForm: React.FC<
  RequestStatusUpdateFormProps
> = ({
  statusOptions,
  onSubmit,
  renderExtraFields,
  extraFieldsValid,
  notesPlaceholder,
  finalizedMessage = "This request has been finalized. No status updates can be made at this time.",
}) => {
  const [status, setStatus] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const canSubmit =
    !!status &&
    notes.trim().length > 0 &&
    notes.length <= 1000 &&
    (extraFieldsValid ? extraFieldsValid(status) : true) &&
    !submitting;

  const submit = async () => {
    if (!status || !canSubmit) {
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({ status, notes: notes.trim() });
      setStatus(null);
      setNotes("");
    } catch {
      return;
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Stack mt="xl" gap="md">
      <Group justify="space-between" align="center">
        <Title order={3}>Update Status</Title>
        {statusOptions.length > 0 && (
          <Button color="green" onClick={submit} disabled={!canSubmit}>
            {submitting ? (
              <>
                <Loader size={16} color="white" mr="xs" />
                Submitting...
              </>
            ) : (
              "Submit Status Update"
            )}
          </Button>
        )}
      </Group>
      {statusOptions.length === 0 ? (
        <Text size="sm">{finalizedMessage}</Text>
      ) : (
        <>
          <Select
            label="New Status"
            placeholder="Select new status"
            data={statusOptions}
            value={status}
            onChange={setStatus}
            allowDeselect={false}
          />
          {status && (
            <>
              {renderExtraFields?.(status)}
              <Textarea
                label="Status Message"
                withAsterisk
                description="Max 1000 characters. The requester will see this."
                placeholder={notesPlaceholder}
                value={notes}
                onChange={(e) => setNotes(e.currentTarget.value)}
                error={
                  notes.length > 1000
                    ? "Notes cannot exceed 1000 characters"
                    : undefined
                }
                autosize
                minRows={3}
              />
            </>
          )}
        </>
      )}
    </Stack>
  );
};
