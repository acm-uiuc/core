import React, { useState } from "react";
import { Button, Modal, Text } from "@mantine/core";
import ReactDiffViewer, { DiffMethod } from "react-diff-viewer-continued";
import { type RequestEditDiff } from "@common/types/generic";
import { formatChicagoTime } from "@ui/components/UrbanaDateTimePicker";

export const formatDiffValue = (value: unknown): string => {
  if (value === null || value === undefined || value === "") {
    return "(not set)";
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (typeof value === "string") {
    const asDate = new Date(value);
    if (/^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(asDate.getTime())) {
      return formatChicagoTime(Math.floor(asDate.getTime() / 1000)) ?? value;
    }
    return value;
  }
  if (typeof value === "number") {
    return String(value);
  }
  return JSON.stringify(value);
};

const wrapText = (text: string, width = 60): string =>
  text
    .split("\n")
    .flatMap((line) => {
      if (line.length <= width) {
        return [line];
      }
      const words = line.split(" ");
      const out: string[] = [];
      let current = "";
      for (const word of words) {
        if (current && current.length + word.length + 1 > width) {
          out.push(current);
          current = word;
        } else {
          current = current ? `${current} ${word}` : word;
        }
      }
      if (current) {
        out.push(current);
      }
      return out;
    })
    .join("\n");

interface EditDiffDetailsProps {
  diff: RequestEditDiff;
  fieldLabels: Record<string, string>;
  formatValue?: (field: string, value: unknown) => string;
}

export const EditDiffDetails: React.FC<EditDiffDetailsProps> = ({
  diff,
  fieldLabels,
  formatValue = (_field, value) => formatDiffValue(value),
}) => {
  const [opened, setOpened] = useState(false);

  const buildSnapshotText = (side: "old" | "new"): string =>
    Object.keys(diff)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => {
        const label = fieldLabels[key] ?? key;
        const value = formatValue(key, diff[key][side]);
        return `${label}:\n${wrapText(value)}`;
      })
      .join("\n\n");

  return (
    <>
      <Button size="xs" variant="light" mt={4} onClick={() => setOpened(true)}>
        More details
      </Button>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title="Edit details"
        size="xl"
      >
        {Object.keys(diff).length > 0 ? (
          <ReactDiffViewer
            oldValue={buildSnapshotText("old")}
            newValue={buildSnapshotText("new")}
            splitView={false}
            hideLineNumbers
            compareMethod={DiffMethod.WORDS}
            showDiffOnly={false}
            styles={{
              contentText: {
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                overflowWrap: "anywhere",
              },
              line: {
                wordBreak: "break-word",
              },
            }}
          />
        ) : (
          <Text c="dimmed">No details available.</Text>
        )}
      </Modal>
    </>
  );
};
