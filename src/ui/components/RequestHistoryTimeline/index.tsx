import React from "react";
import { ScrollArea, Text, Timeline, Tooltip, rem } from "@mantine/core";
import { NameOptionalUserCard } from "@ui/components/NameOptionalCard";
import { formatChicagoTime } from "@ui/components/UrbanaDateTimePicker";
import { currentTimezone, fromNow } from "@common/time";

export interface RequestHistoryItem {
  key: string;
  label: string;
  color: string;
  icon: React.ReactNode;
  createdBy?: string;
  createdAt?: string;
  notes?: string;
  extra?: React.ReactNode;
}

interface RequestHistoryTimelineProps {
  items: RequestHistoryItem[];
}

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
