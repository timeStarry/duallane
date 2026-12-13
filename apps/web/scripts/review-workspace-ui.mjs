import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { preview } from "vite";

// Only these generated conversations are suitable for review attachments.
// Browser contexts are fresh, and neither traffic nor screenshots from other
// test projects are reused.
const output = fileURLToPath(new URL("../../../workspace-qa-artifacts/conversation/", import.meta.url));
const stamp = (minute) => new Date(Date.UTC(2026, 11, 11, 7, minute)).toISOString();
const members = [
  { id: "me", displayName: "林简", role: "member" },
  { id: "yu", displayName: "周予安", role: "member" },
  { id: "li", displayName: "黎夏", role: "member" },
  { id: "gu", displayName: "顾南", role: "member" },
];
const messages = [
  ["yu", "明天下午的走查定在三楼，大家两点方便吗？"],
  ["li", "可以。我带两台不同尺寸的手机。"],
  ["me", "我来整理上次记录里的待确认项。"],
  ["gu", "上周提到的两个问题已经改了，现场可以一起试。"],
  ["yu", "把会议记录也发到群里吧，我提前看一下。"],
  ["me", "整理好了，改动都标在第二页。"],
  ["yu", "收到，我来预订会议室。"],
].map(([authorId, plainText], i) => ({
  id: "note-" + i, kind: "user", conversationId: "studio", authorId,
  authorName: members.find((m) => m.id === authorId).displayName,
  createdAt: stamp(10 + i * 2), plainText,
}));
Object.assign(messages[5], {
  replyToMessageId: "note-4", editedAt: stamp(21),
  attachments: [{ id: "summary", fileName: "周五会议记录.pdf", mimeType: "application/pdf", byteSize: 258457 }],
});
const conversations = [
  { id: "studio", type: "group", title: "产品设计组", memberIds: members.map((m) => m.id),
    lastMessageId: "note-6", lastMessageAt: stamp(22), lastMessageText: messages[6].plainText, lastMessageSenderId: "yu" },
  { id: "week", type: "group", title: "每周分享", memberIds: ["me", "li", "gu"], unreadCount: 2,
    lastMessageAt: stamp(5), lastMessageText: "这周轮到我来讲字体了。", lastMessageSenderId: "li" },
  { id: "plan", type: "group", title: "十二月排期", memberIds: ["me", "yu", "gu"],
    lastMessageAt: stamp(-46), lastMessageText: "下周四有空，一起过一遍。", lastMessageSenderId: "gu" },
  { id: "saved", type: "saved", memberIds: ["me"] },
];

async function capture(browser, origin, width, height) {
  const page = await browser.newPage({
    viewport: { width, height }, locale: "zh-CN", timezoneId: "Asia/Shanghai",
    colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce", serviceWorkers: "block",
  });
  try {
    await page.clock.setFixedTime(new Date(stamp(26)));
    await page.routeWebSocket("**/*", (socket) => socket.onMessage(() => {}));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      const json = (value) => route.fulfill({ json: value });
      if (path.endsWith("/bootstrap")) return json({
        auth: { currentUser: members[0] }, members, preferences: {}, conversations,
      });
      if (path.endsWith("/studio/messages")) return json({ messages });
      if (path === "/api/v1/search") return json({
        messages: [messages[4]],
        files: [{ id: "summary", fileName: "周五会议记录.pdf", conversationId: "studio",
          byteSize: 258457, createdAt: stamp(20), sourceMessageId: "note-5" }],
      });
      if (path.startsWith("/api/")) return json({ ok: true, commands: [], threads: [], preferences: {}, messages: [] });
      return route.continue();
    });
    await page.goto(origin + "/workspace");
    const row = page.locator('[data-message-id="note-5"]');
    await expect(row.getByRole("button", { name: "查看附件 周五会议记录.pdf" })).toBeInViewport();
    await expect(row.getByText("已编辑", { exact: true })).toBeVisible();
    const editor = page.getByRole("combobox", { name: "发送消息到 产品设计组" });
    const draft = "我会提前十分钟到。";
    await editor.fill(draft);
    const shot = async (name) => {
      await page.evaluate(async () => { await document.fonts.ready; });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: output + name + "-" + width + ".png", animations: "disabled", caret: "hide" });
    };
    await shot("conversation");
    await page.keyboard.press("Control+k");
    const search = page.getByLabel("全局搜索关键词", { exact: true });
    await search.fill("会议记录");
    await expect(page.locator("[data-search-hit]")).toHaveCount(2);
    await expect(page.locator("[data-search-hit]").filter({ hasText: "周五会议记录.pdf" })).toBeInViewport();
    await shot("search");
    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();
    await expect(editor).toHaveValue(draft);
  } finally {
    await page.close();
  }
}

const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)), logLevel: "error",
  preview: { host: "127.0.0.1", port: 0, strictPort: false },
});
let browser;
try {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch();
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  await capture(browser, origin, 1440, 900);
  await capture(browser, origin, 390, 844);
} finally {
  await browser?.close();
  await server.close();
}
