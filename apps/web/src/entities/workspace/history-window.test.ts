import { describe, expect, it } from "vitest";
import { addHistoryPage, reconcileLatest, reconcileSnapshot, visibleHistoryGaps, withPendingRows } from "./history-window";
import type { V1Message } from "./store";

const range = (from: number, to: number): V1Message[] =>
  Array.from({ length: to - from + 1 }, (_, index) => {
    const n = from + index;
    return {
      id: "msg" + n, conversationId: "chat", senderId: "peer", senderName: "甲", plainText: "测试",
      reactions: {}, createdAt: new Date(n * 1000).toISOString(),
    };
  });

describe("reading a distant history window", () => {
  it("keeps an explicit gap regardless of which request finishes first", () => {
    const earlier = range(61, 139);
    const latest = range(921, 1000);
    const positioned = addHistoryPage(latest, [], earlier);
    expect(reconcileLatest(earlier, [], latest, true)).toEqual(positioned);
    expect(positioned.gaps).toEqual(["msg139"]);
    expect(reconcileLatest(earlier, [], latest, false)).toEqual({ messages: latest, gaps: [] });
  });

  it("pages forward through multiple disjoint windows without losing, hiding or repeating a row", () => {
    let result = addHistoryPage(range(221, 300), [], range(1, 70));
    result = addHistoryPage(result.messages, result.gaps, range(100, 140));
    expect(result.gaps).toEqual(["msg70", "msg140"]);
    result = addHistoryPage(result.messages, result.gaps, range(71, 130), "msg70");
    expect(result.gaps).toEqual(["msg140"]);
    result = addHistoryPage(result.messages, result.gaps, range(141, 200), "msg140");
    expect(result.gaps).toEqual(["msg200"]);
    result = addHistoryPage(result.messages, result.gaps, range(201, 260), "msg200");
    expect(result).toEqual({ messages: range(1, 300), gaps: [] });
  });

  it("guards the active window and live suffix when rejoining with only 20 recent rows", () => {
    const baseline = range(1, 45);
    const current = [...baseline, ...range(101, 101)];
    const rejoined = reconcileSnapshot(current, [], range(81, 100), baseline);
    expect(rejoined.gaps).toEqual(["msg45"]);
    expect(rejoined.messages).toEqual([...baseline, ...range(81, 101)]);
    expect(addHistoryPage(rejoined.messages, rejoined.gaps, range(46, 100), "msg45"))
      .toEqual({ messages: range(1, 101), gaps: [] });
  });

  it("retains a retry even when another author chose the same client ID", () => {
    const retry = { ...range(15, 15)[0], clientMessageId: "c1", status: "failed" as const };
    const ack = { ...range(16, 16)[0], clientMessageId: "c1" };
    const peer = { ...ack, senderId: "other" };
    expect(withPendingRows([retry], [peer])).toEqual([peer, retry]);
    expect(withPendingRows([retry], [ack])).toEqual([ack]);
    const skewed = { ...ack, createdAt: new Date(99_000).toISOString() };
    expect(withPendingRows([ack, ...range(17, 17)], [skewed], [ack])).toEqual([skewed, ...range(17, 17)]);
    expect(withPendingRows(range(1, 19), [ack], range(16, 17))).toEqual([ack, ...range(18, 19)]);
  });

  it("retains hidden rows as cursors without exposing their content", () => {
    const latest = range(8, 10);
    latest[0].hiddenByCurrentUser = true;
    const first = addHistoryPage(latest, [], range(1, 4));
    expect(visibleHistoryGaps(first.messages, first.gaps).get("msg9")).toBe("msg4");
    const full = addHistoryPage(first.messages, first.gaps, range(5, 9), "msg4");
    expect(full.messages.find((m) => m.id === "msg8")?.hiddenByCurrentUser).toBe(true);
    expect(full.gaps).toEqual([]);
  });
});
