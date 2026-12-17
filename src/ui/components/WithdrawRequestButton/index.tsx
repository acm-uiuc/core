import React, { useState } from "react";
import { Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core";

interface WithdrawRequestButtonProps {
  onWithdraw: (reason: string) => Promise<void>;
  requestNoun?: string;
}

export const WithdrawRequestButton: React.FC<WithdrawRequestButtonProps> = ({
  onWithdraw,
  requestNoun = "request",
}) => {
  const [opened, setOpened] = useState(false);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const trimmed = reason.trim();
  const tooLong = reason.length > 500;
  const canSubmit = trimmed.length > 0 && !tooLong && !submitting;

  const close = () => {
    if (submitting) {
      return;
    }
    setOpened(false);
    setReason("");
  };

  const submit = async () => {
    if (!canSubmit) {
      return;
    }
    setSubmitting(true);
    try {
      await onWithdraw(trimmed);
      setOpened(false);
      setReason("");
    } catch {
      return;
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Button color="red" variant="light" onClick={() => setOpened(true)}>
        Withdraw {requestNoun}
      </Button>
      <Modal
        opened={opened}
        onClose={close}
        title={`Withdraw this ${requestNoun}?`}
        centered
      >
        <Stack gap="md">
          <Text size="sm">
            Withdrawing can't be undone. The {requestNoun} will stay in the
            history as withdrawn, and you'd need to submit a new one.
          </Text>
          <Textarea
            label="Reason for withdrawing"
            withAsterisk
            description="Max 500 characters."
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            error={tooLong ? "Reason cannot exceed 500 characters" : undefined}
            autosize
            minRows={2}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={close} disabled={submitting}>
              Cancel
            </Button>
            <Button
              color="red"
              onClick={submit}
              disabled={!canSubmit}
              loading={submitting}
            >
              Withdraw
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
};
