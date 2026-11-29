import React from "react";
import { ScrollArea, Text, Timeline, Tooltip, rem } from "@mantine/core";
import { NameOptionalUserCard } from "@ui/components/NameOptionalCard";
import { formatChicagoTime } from "@ui/components/UrbanaDateTimePicker";
import { currentTimezone, fromNow } from "@common/time";

export interface RequestHistoryItem {
  /** Unique key for React, e.g. `${createdAt}#${status}`. */
  key: string;
  /** Status text shown as the entry's title, e.g. "Approved". */
  label: string;
  /** Mantine color name for the bullet and line, or "black". */
  color: string;
  icon: React.ReactNode;
  createdBy?: string;
  /** ISO timestamp. */
  createdAt?: string;
  notes?: string;
  /** Module-specific content (buttons, amounts, ...) shown under the notes. */
  extra?: React.ReactNode;
}

interface RequestHistoryTimelineProps {
  items: RequestHistoryItem[];
}

/**
 * Status history for request-style modules (room requests, funding requests).
 * Each entry's line takes the color of the next entry, so the timeline reads
 * like a progress bar.
 */
export const RequestHistoryTimeline: React.FC<RequestHistoryTimelineProps> = ({
  items,
}) => (
  <ScrollArea
    type="auto"
    offsetScrollbars
    styles={{ root: { maxWidth: "100%" } }}
  >
    <Timeline
      active={items.length}
      bulletSize={22}
      lineWidth={2}
      style={{ minWidth: rem(260) }}
    >
      {items.map((item, i) => {
        const lineColor = items[i + 1]?.color ?? item.color;
        const bulletBg =
          item.color === "black"
            ? "var(--mantine-color-dark-6)"
            : `var(--mantine-color-${item.color}-filled)`;
        return (
          <Timeline.Item
            key={item.key}
            bullet={item.icon}
            color={lineColor}
            styles={{
              itemBullet: {
                backgroundColor: bulletBg,
                borderColor: bulletBg,
                color: "var(--mantine-color-white)",
              },
            }}
            title={
              <Text size="md" fw={400}>
                {item.label}
              </Text>
            }
          >
            {item.createdBy && <NameOptionalUserCard email={item.createdBy} />}
            {item.notes && (
              <Text c="dimmed" size="xs" mt={4}>
                {item.notes}
              </Text>
            )}
            {item.extra}
            {item.createdAt && (
              <Tooltip
                label={formatChicagoTime(
                  Math.floor(new Date(item.createdAt).getTime() / 1000),
                )}
                position="top"
                withArrow
              >
                <Text c="dimmed" size="xs" mt={2}>
                  {fromNow(item.createdAt, currentTimezone())}
                </Text>
              </Tooltip>
            )}
          </Timeline.Item>
        );
      })}
    </Timeline>
  </ScrollArea>
);
