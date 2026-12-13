import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";

// Use real browser storage and UI, with synthetic identities and controlled HTTP
// replies. The live Go acceptance suite exercises the matching server contract.
const sessionCookie = "synthetic-browser-account";
const expectedUser = "X-DualLane-Expected-User";

async function setBrowserAccount(context: BrowserContext, url: string, value: string) {
  await context.addCookies([{ name: sessionCookie, value, url, httpOnly: true }]);
}

async function openWorkspace(page: Page, sharedCookie = false, options: {
  bot?: boolean; history?: number; rapid?: boolean; namesakes?: boolean; original?: Record<string, unknown>;
  batch?: { plainText: string; attachments: Record<string, unknown>[] };
  unread?: { unreadCount: number; firstUnreadMessageId: string };
  fileRoute?: (route: Route) => Promise<void>;
} = {}) {
  const members = options.namesakes ? [
    { id: "B", displayName: "小禾", handle: "xiaohe" },
    { id: "C", displayName: "小林", handle: "xiaolin" },
    { id: "usr_bot_review", displayName: "小禾", role: "bot" },
  ] : [];
  let typing!: () => void;
  let recall!: (messageId: string) => void;
  let editElsewhere!: (message: Record<string, unknown>) => void;
  const account = {
    id: "A", checks: 0, failVerification: false, writes: 0, rejectedWrites: 0,
    socketUser: "", rejectSocket: () => {},
  };
  await page.routeWebSocket("**/ws/workspace", (socket) => {
    socket.onMessage((data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data);
      if (frame.type === "hello") account.socketUser = frame.expectedUserId;
    });
    let seq = 0;
    typing = () => socket.send(JSON.stringify({
      type: "event", event: {
        type: "conversation.typing", conversationId: "group", actorId: "B",
        payload: { conversationId: "group", userId: "B", displayName: "小禾", state: "typing" },
      },
    }));
    recall = (messageId) => socket.send(JSON.stringify({
      type: "event", event: {
        seq: ++seq, type: "message.recalled", targetId: messageId, conversationId: "group",
      },
    }));
    editElsewhere = (message) => socket.send(JSON.stringify({
      type: "event", event: {
        seq: ++seq, type: "message.edited", targetId: message.id, conversationId: "group", payload: { message },
      },
    }));
    account.rejectSocket = () => socket.send(JSON.stringify({
      version: 1, type: "error", error: { code: "auth.required" },
    }));
  });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const id = sharedCookie
      ? (await page.context().cookies(url.origin)).find((cookie) => cookie.name === sessionCookie)?.value
      : account.id;
    const expected = await route.request().headerValue(expectedUser);
    if (url.pathname.endsWith("/bootstrap") && expected) {
      account.checks++;
      if (account.failVerification) return route.abort("failed");
    }
    if (!id || (expected && expected !== id)) {
      if (url.pathname === "/api/workspace/messages") account.rejectedWrites++;
      return route.fulfill({ status: 401, json: { error: { code: "auth.required" } } });
    }
    if (options.fileRoute && url.pathname.startsWith("/api/workspace/files/")) return options.fileRoute(route);
    if (sharedCookie && url.pathname === "/api/auth/logout") {
      await page.context().clearCookies({ name: sessionCookie });
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === "/api/workspace/messages") account.writes++;
    if (options.namesakes && url.pathname.endsWith("/emote-settings")) {
      return route.fulfill({ json: { settings: { replyAutoMention: true } } });
    }
    if (url.pathname.endsWith("/bootstrap")) {
      const memberIds = options.namesakes ? ["A", ...members.map((member) => member.id)]
        : options.bot ? ["A", "B", "usr_bot_review"] : ["A", "B"];
      return route.fulfill({ json: {
        auth: { currentUser: { id, displayName: id, role: "member" } },
        preferences: {},
        members,
        conversations: [
          { id: "group", type: "group", title: "共同会话", memberIds, ...options.unread,
            ...(options.batch && { lastMessageId: "quote", lastMessagePlainText: options.batch.plainText }) },
          { id: "saved-" + id, type: "saved", memberIds: [id] },
        ],
      } });
    }
    if (url.pathname.endsWith("/group/messages")) {
      if (url.searchParams.has("before")) return route.fulfill({ json: { messages: [] } });
      const createdAt = new Date().toISOString();
      const count = options.history ?? 0;
      return route.fulfill({ json: { messages: [
        ...Array.from({ length: count }, (_, index) => ({
          id: `history-${index}`, authorId: "B", conversationId: "group", plainText: `以往记录 ${index}`,
          ...(options.rapid && index === 3 ? { replyToMessageId: "outside" } : {}),
          createdAt: options.rapid
            ? new Date(Date.UTC(2026, 10, 18, 9, index >= 2 ? 1 : 0, 10 * index)).toISOString()
            : new Date(Date.parse(createdAt) - (count - index) * 60_000).toISOString(),
        })),
        { id: "original", authorId: id, conversationId: "group", plainText: "已发送的原文", createdAt, ...options.original },
        { id: "quote", authorId: id === "A" ? "B" : "A", conversationId: "group", plainText: "待回复的消息", createdAt, ...options.batch },
        ...(options.namesakes ? [
          { id: "colleague", authorId: "C", conversationId: "group", plainText: "讨论进度", createdAt },
          { id: "bot", authorId: "usr_bot_review", kind: "bot", conversationId: "group", plainText: "自动汇总", createdAt },
        ] : []),
      ] } });
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/workspace");
  const editor = page.getByRole("combobox", { name: "发送消息到 共同会话" });
  const original = page.locator('[data-message-id="original"]');
  const quote = page.locator('[data-message-id="quote"]');
  await expect(editor).toBeVisible();
  await expect(original).toBeVisible();
  return { account, editor, original, quote, editElsewhere: (message: Record<string, unknown>) => editElsewhere(message),
    typing: () => typing(), recall: (messageId: string) => recall(messageId) };
}

test("typing in the header preserves the message area and a cleared draft does not publish a notice", async ({ page }) => {
  const { editor, typing } = await openWorkspace(page);
  const scroll = page.getByTestId("workspace-timeline-scroll");
  const geometry = () => scroll.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return [rect.top, rect.bottom, node.clientHeight];
  });
  const before = await geometry();
  typing();
  await expect(page.getByTestId("header-typing-status")).toHaveText("小禾 正在输入…");
  await expect(page.getByTestId("timeline-typing-bar")).toHaveCount(0);
  expect(await geometry()).toEqual(before);

  let notices = 0;
  await page.route("**/api/v1/conversations/group/typing", (route) => {
    notices++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.clock.install();
  await editor.fill("很快又删掉");
  await editor.fill("");
  await page.clock.fastForward(500);
  await editor.fill("继续打字");
  await editor.fill("继续打字，稍等");
  await page.clock.fastForward(500);
  await expect.poll(() => notices).toBe(1);
  expect(await geometry()).toEqual(before);
});

test("a long group preview keeps a verified file count in view without interpreting typed labels", async ({ page }) => {
  const caption = "这份排班表和场地说明请大家到场前逐项核对，收尾需要再留两个人。";
  const labels = "[文件][文件][文件]";
  const batch = { plainText: caption + labels, attachments: ["a", "b", "c"].map((id) => ({
    id, fileName: `排班-${id}.txt`, mimeType: "text/plain", byteSize: 124,
  })) };
  const { editor, recall } = await openWorkspace(page, false, { batch });
  const row = page.getByRole("button", { name: /共同会话/ }).filter({ hasText: "3 个附件" });
  await expect(row).toBeVisible();
  await expect(row).toContainText(caption);
  await expect(row).not.toContainText(labels);
  const geometry = await row.getByText("3 个附件", { exact: true }).evaluate((counter) => ({
    right: counter.getBoundingClientRect().right,
    edge: counter.closest("button")!.getBoundingClientRect().right,
    clipped: counter.clientWidth < counter.scrollWidth,
  }));
  expect(geometry.right).toBeLessThanOrEqual(geometry.edge);
  expect(geometry.clipped).toBe(false);
  await editor.fill(labels);
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("button", { name: /共同会话/ }).filter({ hasText: labels })).toBeVisible();
  await editor.fill("");
  await expect(row).toBeVisible();
  recall("quote");
  await expect(row).toHaveCount(0);
});

const previewPhotos = [
  { id: "photo-one", fileName: "入口.png", mimeType: "image/png", byteSize: 420 },
  { id: "schedule", fileName: "排班.txt", mimeType: "text/plain", byteSize: 42 },
  { id: "manual", fileName: "仅下载.png", mimeType: "image/png", downloadUrl: "/api/workspace/files/manual/download", byteSize: 40 },
  { id: "vector", fileName: "示意.svg", mimeType: "image/svg+xml", byteSize: 42 },
  { id: "photo-two", fileName: "市集摊位平面图第二版.png", mimeType: "image/png", byteSize: 420 },
];

async function openPhotos(page: Page, single = false, fail = false) {
  const requests: string[] = [];
  const { original } = await openWorkspace(page, false, {
    original: { attachments: single ? previewPhotos.slice(0, 1) : previewPhotos },
    fileRoute: (route) => {
      requests.push(new URL(route.request().url()).pathname);
      return fail
        ? route.fulfill({ status: 503, headers: { "Cache-Control": "no-store" } })
        : route.fulfill({ path: "apps/web/public/apple-touch-icon.png", contentType: "image/png" });
    },
  });
  return {
    requests,
    recover: () => { fail = false; },
    open: async (name: string) => {
      await original.getByRole("button", { name: `预览图片 ${name}`, exact: true }).click();
      const viewer = page.getByRole("dialog", { name, exact: true });
      await expect(viewer).toBeVisible();
      return viewer;
    },
  };
}

test("image preview skips documents, preserves the tapped photo and resets zoom on navigation", async ({ page }) => {
  const { open, requests } = await openPhotos(page);
  const previews = ["/api/workspace/files/photo-one/preview", "/api/workspace/files/photo-two/preview"];
  await expect.poll(() => [...new Set(requests)].sort()).toEqual(previews);
  const second = await open("市集摊位平面图第二版.png");
  await expect(second.getByText("2 / 2", { exact: true })).toBeVisible();
  await expect(second.getByRole("button", { name: "下一张" })).toBeDisabled();
  await second.getByRole("button", { name: "放大图片" }).click();
  await expect(second.getByText("125%")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  const first = page.getByRole("dialog", { name: "入口.png", exact: true });
  await expect(first.getByText("1 / 2", { exact: true })).toBeVisible();
  await expect(first.getByText("适应", { exact: true })).toBeVisible();
  await first.getByRole("button", { name: "下一张" }).click();
  await expect(second).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(first).toBeVisible();
  expect([...new Set(requests)].sort()).toEqual(previews);
  await page.keyboard.press("Escape");
  await expect(first).toBeHidden();
  await expect(page.getByRole("button", { name: "预览图片 市集摊位平面图第二版.png" })).toBeFocused();
});

test("image preview pans to all four edges with Shift and reserves plain arrows for paging", async ({ page }) => {
  const { open } = await openPhotos(page);
  const viewer = await open("入口.png");
  await page.setViewportSize({ width: 320, height: 460 });
  await expect(viewer).toHaveAccessibleDescription(/Shift.*方向键/);
  await expect(viewer.getByRole("button", { name: "放大图片" })).toBeEnabled();
  for (let step = 0; step < 4; step++) await page.keyboard.press("=");
  await expect(viewer.getByText("200%", { exact: true })).toBeVisible();
  const viewport = viewer.getByTestId("lightbox-viewport");
  const panToEdge = async (key: string, edge: "left" | "right" | "top" | "bottom") => {
    for (let step = 0; step < 3; step++) await page.keyboard.press(`Shift+${key}`);
    await expect.poll(() => viewport.evaluate((box, side) => {
      const picture = box.querySelector("img")!.getBoundingClientRect();
      const area = box.getBoundingClientRect();
      return Math.abs(picture[side] - area[side]);
    }, edge)).toBeLessThan(1);
  };
  await panToEdge("ArrowLeft", "right");
  await panToEdge("ArrowRight", "left");
  await panToEdge("ArrowUp", "bottom");
  await panToEdge("ArrowDown", "top");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog", { name: "市集摊位平面图第二版.png" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(viewer.getByText("适应", { exact: true })).toBeVisible();
});

test("image preview keeps the photo and all touch controls inside a short screen", async ({ page }) => {
  const { open } = await openPhotos(page);
  const viewer = await open("市集摊位平面图第二版.png");
  for (const size of [{ width: 320, height: 410 }, { width: 680, height: 320 }]) {
    await page.setViewportSize(size);
    await expect.poll(() => viewer.evaluate((dialog) => {
      const box = dialog.getBoundingClientRect();
      const image = dialog.querySelector("img")!;
      const picture = image.getBoundingClientRect();
      return image.naturalWidth > 0 && picture.height > 80 && dialog.scrollHeight <= dialog.clientHeight + 1
        && [...dialog.querySelectorAll("button")].every((button) => {
          const r = button.getBoundingClientRect();
          return r.width >= 44 && r.height >= 44 && r.left >= box.left && r.right <= box.right
            && r.top >= box.top && r.bottom <= box.bottom && (r.top >= picture.bottom || r.bottom <= picture.top);
        });
    })).toBe(true);
  }
  await viewer.getByRole("button", { name: "在对话中定位" }).click();
  await expect(viewer).toBeHidden();
});

test("image preview keeps a zoomed image in reach after a long drag and a resize", async ({ page }) => {
  const { open } = await openPhotos(page);
  const viewer = await open("入口.png");
  await page.setViewportSize({ width: 320, height: 460 });
  const viewport = viewer.getByTestId("lightbox-viewport");
  await expect(viewer.getByRole("button", { name: "放大图片" })).toBeEnabled();
  await viewport.dblclick();
  await expect(viewer.getByText("200%", { exact: true })).toBeVisible();
  const frame = (await viewport.boundingBox())!;
  await page.mouse.move(frame.x + 15, frame.y + 15);
  await page.mouse.down();
  await page.mouse.move(frame.x + frame.width - 2, frame.y + frame.height - 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => viewport.evaluate((box) => {
    const picture = box.querySelector("img")!.getBoundingClientRect();
    const area = box.getBoundingClientRect();
    return picture.left <= area.left + 1 && picture.top <= area.top + 1
      && picture.right >= area.right - 1 && picture.bottom >= area.bottom - 1;
  })).toBe(true);
  await page.setViewportSize({ width: 1200, height: 810 });
  await expect.poll(() => viewport.evaluate((box) => {
    const img = box.querySelector("img")!.getBoundingClientRect();
    const area = box.getBoundingClientRect();
    return Math.abs(img.x + img.width / 2 - area.x - area.width / 2) < 1
      && Math.abs(img.y + img.height / 2 - area.y - area.height / 2) < 1;
  })).toBe(true);
  await page.keyboard.press("0");
  await expect(viewer.getByText("适应", { exact: true })).toBeVisible();
});

test("image preview recovers from failure on demand and hides single-item paging", async ({ page }) => {
  const { open, requests, recover } = await openPhotos(page, true, true);
  const viewer = await open("入口.png");
  await expect(viewer.getByText("图片加载失败", { exact: true })).toBeVisible();
  await expect(viewer.getByRole("button", { name: /上一张|下一张/ })).toHaveCount(0);
  await expect(viewer.getByRole("button", { name: "下载文件" })).toBeEnabled();
  await expect(viewer.getByRole("button", { name: "放大图片" })).toBeDisabled();
  const attempts = requests.length;
  recover();
  await viewer.getByRole("button", { name: "重新加载" }).click();
  await expect.poll(() => viewer.locator("img").evaluate((img) =>
    img instanceof HTMLImageElement && img.naturalWidth > 0)).toBe(true);
  await expect(viewer.getByRole("button", { name: "放大图片" })).toBeEnabled();
  expect(requests.slice(attempts)).toEqual(["/api/workspace/files/photo-one/preview"]);
});

test("image preview is discarded when switching from Workspace to the private lane and back", async ({ page }) => {
  const { open } = await openPhotos(page, true);
  const viewer = await open("入口.png");
  await expect(viewer.getByRole("button", { name: "放大图片" })).toBeEnabled();
  await page.keyboard.press("Control+2");
  await expect(viewer).toHaveCount(0);
  await expect(page.getByRole("button", { name: "立即创建加密房间" })).toBeVisible();
  await page.keyboard.press("Control+1");
  await expect(page.getByRole("button", { name: "预览图片 入口.png" })).toBeVisible();
  await expect(viewer).toHaveCount(0);
});

test("image preview is disabled until an uploaded photo has a confirmed message ID", async ({ page }) => {
  await openWorkspace(page);
  const pending = waitForRelease();
  const photo = { id: "new-photo", fileName: "apple-touch-icon.png", mimeType: "image/png" };
  const path = `apps/web/public/${photo.fileName}`;
  await page.route("**/api/workspace/files/uploads/reserve", (route) => route.fulfill({ json: {
    status: "reserved",
    attachment: { ...photo, byteSize: route.request().postDataJSON().byteSize },
    upload: { id: "photo-upload", mode: "single", partCount: 1 },
  } }));
  await page.route("**/api/workspace/files/new-photo/preview", (route) =>
    route.fulfill({ path, contentType: photo.mimeType }));
  await page.route("**/api/workspace/messages", async (route) => {
    const { clientMessageId } = route.request().postDataJSON();
    await pending.done;
    return route.fulfill({ status: 201, json: { message: {
      id: "sent-photo", authorId: "A", conversationId: "group", clientMessageId,
      plainText: "[文件]", attachments: [photo], createdAt: new Date().toISOString(),
    } } });
  });
  await page.getByLabel("选择共享空间上传文件").setInputFiles(path);
  await expect(page.getByRole("button", { name: `移除待发附件 ${photo.fileName}` })).toBeVisible();
  const preview = page.getByRole("button", { name: `预览图片 ${photo.fileName}`, exact: true });
  try {
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.locator('[data-message-id^="opt_"]').locator(preview)).toBeDisabled();
  } finally {
    pending.release();
  }
  await page.locator('[data-message-id="sent-photo"]').locator(preview).click();
  await expect(page.getByRole("dialog", { name: photo.fileName })).toBeVisible();
});

async function locateMessage(page: Page, id: string, plainText: string) {
  await page.route("**/api/v1/search?**", (route) => route.fulfill({ json: {
    messages: [{ id, plainText, authorId: "B", conversationId: "group", createdAt: new Date().toISOString() }],
    files: [],
  } }));
  await page.keyboard.press("Control+k");
  const search = page.getByLabel("全局搜索关键词", { exact: true });
  await search.fill(plainText);
  await page.locator("[data-search-hit]").click();
  await expect(search).toBeHidden();
  await expect(page.locator(`[data-message-id="${id}"]`)).toBeInViewport();
}

test("glass headers respect the transparency setting without blurring every received message", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("duallane-v1-appearance", JSON.stringify({
    preference: "light", transparency: "glass", accent: "azure",
  })));
  const { quote } = await openWorkspace(page);
  const header = page.locator("header").filter({ has: page.getByRole("button", { name: "搜索本会话聊天记录" }) });
  await expect(header).toHaveCSS("backdrop-filter", /blur\(/);
  const bubble = quote.getByText("待回复的消息", { exact: true });
  await expect(bubble).toBeVisible();
  const readStyle = () => bubble.evaluate((el) => {
    for (let parent: Element | null = el; parent && !parent.hasAttribute("data-message-id"); parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.backdropFilter !== "none") return false;
    }
    return true;
  });
  expect(await readStyle()).toBe(true);
  await page.evaluate(() => { document.documentElement.dataset.transparency = "solid"; });
  await expect(header).toHaveCSS("backdrop-filter", "none");
  expect(await readStyle()).toBe(true);
});

test("locating a result in a short conversation keeps the timeline following its tail", async ({ page }) => {
  await openWorkspace(page);
  const timeline = page.getByTestId("workspace-timeline-scroll");
  expect(await timeline.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  await locateMessage(page, "quote", "待回复的消息");
  await expect(page.getByTestId("scroll-to-bottom-btn")).toHaveCount(0);
});

test("return unread action reserves its own row, keeps the tail pinned and reveals all of a narrow message", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 710 });
  await openWorkspace(page, false, { history: 42, unread: { unreadCount: 31, firstUnreadMessageId: "history-12" } });
  const list = page.getByTestId("workspace-timeline-scroll");
  const jump = page.getByTestId("return-unread-banner");
  const close = page.getByRole("button", { name: "关闭新消息提示" });
  await expect(jump).toBeVisible();
  const scrollBox = (await list.boundingBox())!;
  for (const control of [jump, close]) {
    const box = (await control.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(scrollBox.y + 1);
    expect(Math.min(box.height, box.width)).toBeGreaterThanOrEqual(44);
  }
  await expect(list.locator('[data-message-id="quote"]')).toBeInViewport({ ratio: 1 });
  await close.click();
  await expect(jump).toHaveCount(0);
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
  await expect(list.locator('[data-message-id="quote"]')).toBeInViewport({ ratio: 1 });
});

test("return unread preserves individual times without repeating a minute and starts a new run at replies", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  await openWorkspace(page, false, { history: 6, rapid: true });
  const row = (n: number) => page.locator(`[data-message-id="history-${n}"]`);
  const clock = (n: number) => row(n).locator("time").first();
  await expect(clock(0)).toHaveCSS("opacity", "1");
  await expect(clock(1)).toHaveAttribute("datetime", /T09:00:10/);
  await expect(clock(1)).toHaveCSS("opacity", "0");
  await expect(clock(2)).toHaveCSS("opacity", "1");
  await expect(row(3).getByRole("button", { name: /名片/ })).toBeVisible();
  await expect(row(4).getByRole("button", { name: /名片/ })).toBeVisible();
  await expect(clock(5)).toHaveCSS("opacity", "0");
  await expect(row(1)).toBeInViewport({ ratio: 1 });
  const before = await row(1).boundingBox();
  await row(1).hover();
  await expect(clock(1)).toHaveCSS("opacity", "1");
  expect(await row(1).boundingBox()).toEqual(before);
});

test("return unread keeps the visible boundary and count after marking a short conversation read", async ({ page }) => {
  const read = page.waitForRequest("**/conversations/group/read");
  const { quote } = await openWorkspace(page, false, {
    unread: { unreadCount: 1, firstUnreadMessageId: "quote" },
  });
  const timeline = page.getByTestId("workspace-timeline-scroll");
  const boundary = timeline.getByRole("separator", { name: "以下为新消息" });
  await expect(quote).toBeInViewport({ ratio: 1 });
  await expect(boundary).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("return-unread-banner")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "关闭新消息提示" })).toHaveCount(0);
  expect((await read).postDataJSON()).toEqual({ messageId: "quote" });
  await expect(boundary).toHaveText("以下为新消息 · 1 条");
  await expect(boundary).toHaveAccessibleDescription("1 条新消息");
  await expect(timeline.locator('[aria-current="location"]')).toHaveCount(0);
  expect(await timeline.evaluate((el) => el.scrollTop)).toBe(0);
});

test("return unread stays dismissed after manually reading the boundary and scrolling back to the tail", async ({ page }) => {
  await openWorkspace(page, false, { history: 42, unread: { unreadCount: 31, firstUnreadMessageId: "history-12" } });
  const timeline = page.getByTestId("workspace-timeline-scroll");
  const boundary = timeline.getByRole("separator", { name: "以下为新消息" });
  const first = timeline.locator('[data-message-id="history-12"]');
  const banner = page.getByTestId("return-unread-banner");
  await expect(first).not.toBeInViewport();
  await expect(banner).toHaveText("31 条新消息");
  const point = await boundary.evaluate((el) => {
    el.scrollIntoView({ block: "center" });
    return el.getBoundingClientRect().top;
  });
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(banner).toHaveCount(0);
  await expect(boundary).toHaveText("以下为新消息 · 31 条");
  expect(Math.abs(await boundary.evaluate((el) => el.getBoundingClientRect().top) - point)).toBeLessThanOrEqual(1);
  await timeline.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(first).not.toBeInViewport();
  await expect(banner).toHaveCount(0);
});

test("return unread still jumps to an off-screen start in a long conversation", async ({ page }) => {
  await openWorkspace(page, false, { history: 42, unread: { unreadCount: 31, firstUnreadMessageId: "history-12" } });
  const timeline = page.getByTestId("workspace-timeline-scroll");
  const boundary = timeline.getByRole("separator", { name: "以下为新消息" });
  const first = timeline.locator('[data-message-id="history-12"]');
  const banner = page.getByTestId("return-unread-banner");
  await expect(first).not.toBeInViewport();
  await expect(banner).toBeVisible();
  // A manual scroll immediately after the jump must not depend on wall-clock time.
  await page.clock.setFixedTime(new Date());
  await banner.click();
  await expect(boundary).toBeInViewport({ ratio: 1 });
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(banner).toHaveCount(0);
  const bottom = page.getByTestId("scroll-to-bottom-btn");
  await expect(bottom).toBeVisible();
  await timeline.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(bottom).toHaveCount(0);
  await expect(banner).toHaveCount(0);
});

test("return unread retains the window detail when only a later message is visible", async ({ page }) => {
  await openWorkspace(page, false, { unread: { unreadCount: 3, firstUnreadMessageId: "outside-window" } });
  const boundary = page.getByRole("separator", { name: "当前可回看的新消息" });
  await expect(boundary).toBeInViewport({ ratio: 1 });
  await expect(boundary).toHaveText("当前可回看的新消息 · 1 条");
  await expect(page.getByTestId("return-unread-banner")).toHaveText("3 条新消息 · 当前可回看 1 条");
  await page.getByRole("button", { name: "关闭新消息提示" }).click();
  await expect(page.getByTestId("return-unread-banner")).toHaveCount(0);
  await expect(boundary).toBeInViewport({ ratio: 1 });
});

test("return unread fetches the actual first message, then updates the count as the history gap closes", async ({ page }) => {
  const { quote } = await openWorkspace(page, false, {
    history: 28, unread: { unreadCount: 33, firstUnreadMessageId: "outside" },
  });
  const timeline = page.getByTestId("workspace-timeline-scroll");
  const banner = page.getByTestId("return-unread-banner");
  const first = timeline.locator('[data-message-id="outside"]');
  const partial = timeline.getByRole("separator", { name: "当前可回看的新消息" });
  const history = (id: string, offset: number) => ({
    id, authorId: "B", conversationId: "group", plainText: id,
    createdAt: new Date(Date.now() - (120 - offset) * 60_000).toISOString(),
  });
  await page.route("**/conversations/group/messages?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("around") === "outside") return route.fulfill({ json: { messages: [
      ...Array.from({ length: 14 }, (_, i) => history(`read-${i}`, i)),
      history("outside", 14), history("next", 15),
    ] } });
    if (query.get("after") === "next") return route.fulfill({ json: { messages: [
      history("middle-a", 16), history("middle-b", 17), history("history-0", 18),
    ] } });
    return route.fallback();
  });
  await expect(banner).toHaveText("33 条新消息 · 当前可回看 29 条");
  await expect(first).toHaveCount(0);
  await banner.click();
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(partial).toHaveText("当前可回看的新消息 · 31 条");
  await expect(timeline.locator('[role="separator"] + [data-message-id="outside"]')).toHaveCount(1);
  const top = await first.evaluate((el) => el.getBoundingClientRect().top);
  await page.getByRole("button", { name: "继续加载后续消息" }).click();
  await expect(timeline.getByRole("separator", { name: "以下为新消息" })).toHaveText("以下为新消息 · 33 条");
  expect(Math.abs(await first.evaluate((el) => el.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(1);
  await page.getByTestId("scroll-to-bottom-btn").click();
  await expect(quote).toBeInViewport({ ratio: 1 });
  await expect(banner).toHaveCount(0);
});

test("return unread moves past a recalled first message and clears the batch after the last recall", async ({ page }) => {
  const { recall, account } = await openWorkspace(page, false, {
    history: 1, unread: { unreadCount: 2, firstUnreadMessageId: "history-0" },
  });
  const divider = page.getByRole("separator", { name: "以下为新消息" });
  await expect(divider).toHaveText("以下为新消息 · 2 条");
  await expect.poll(() => account.socketUser).toBe("A");
  recall("history-0");
  await expect(page.locator('[role="separator"] + [data-message-id="quote"]')).toHaveCount(1);
  await expect(divider).toHaveText("以下为新消息 · 1 条");
  recall("quote");
  await expect(page.getByTestId("timeline-unread-divider")).toHaveCount(0);
  await expect(page.getByTestId("return-unread-banner")).toHaveCount(0);
});

test("return unread cancels a pending jump when the first message is recalled", async ({ page }) => {
  const { account, recall, quote } = await openWorkspace(page, false, {
    history: 24, unread: { unreadCount: 26, firstUnreadMessageId: "pending" },
  });
  let release!: () => void;
  const pause = new Promise<void>((resolve) => { release = resolve; });
  const around = "**/conversations/group/messages?*around=pending*";
  await page.route(around, async (route) => {
    await pause;
    await route.fulfill({ json: { messages: [{
      id: "pending", authorId: "B", conversationId: "group", plainText: "过期的历史响应",
      createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }] } });
  });
  await expect.poll(() => account.socketUser).toBe("A");
  const response = page.waitForResponse(around);
  await page.getByTestId("return-unread-banner").click();
  const locating = page.getByText("正在定位消息…");
  try {
    await expect(locating).toBeVisible();
    recall("pending");
    await expect(locating).toHaveCount(0);
    await expect(page.getByRole("separator", { name: "以下为新消息" })).toHaveText("以下为新消息 · 25 条");
  } finally {
    release();
  }
  await (await response).finished();
  await expect(quote).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-message-id="pending"]')).toHaveCount(0);
  await expect(page.getByTestId("return-unread-banner")).toHaveCount(0);
});

test("a growing composer and a smaller viewport keep the latest message visible without pulling a reader out of history", async ({ page }) => {
  const { editor, quote } = await openWorkspace(page, false, { history: 24 });
  const timeline = page.getByTestId("workspace-timeline-scroll");
  const distance = () => timeline.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  const height = () => editor.evaluate((el) => el.getBoundingClientRect().height);
  const jump = page.getByTestId("scroll-to-bottom-btn");
  await page.setViewportSize({ width: 320, height: 640 });
  await expect.poll(height).toBe(44);
  const editorBox = await editor.boundingBox();
  const center = editorBox!.y + editorBox!.height / 2;
  for (const name of ["上传文件附件", "表情与贴纸", "发送"]) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toBeInViewport({ ratio: 0.99 });
    const box = await button.boundingBox();
    expect(Math.min(box!.height, box!.width)).toBeGreaterThanOrEqual(44);
    expect(Math.abs(box!.y + box!.height / 2 - center)).toBeLessThanOrEqual(2);
  }
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 320, height: 420 });
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await editor.fill("一二三四五六七八九十".repeat(2));
  await expect.poll(height).toBeGreaterThan(44);
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await expect(quote).toBeInViewport();
  await page.setViewportSize({ width: 640, height: 560 });
  await expect.poll(height).toBe(44);
  await editor.fill("");
  await locateMessage(page, "history-8", "以往记录 8");
  await expect(jump).toBeVisible();
  const position = await timeline.evaluate((el) => el.scrollTop);
  await editor.fill("第一行\n第二行\n第三行\n第四行");
  await expect.poll(height).toBeGreaterThan(44);
  await page.setViewportSize({ width: 640, height: 450 });
  await expect(page.locator('[data-message-id="history-8"]')).toBeInViewport();
  expect(Math.abs(await timeline.evaluate((el) => el.scrollTop) - position)).toBeLessThanOrEqual(1);
  await jump.click();
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await expect(jump).toBeHidden();
});

test("mention and slash suggestions respect the caret, IME confirmation, and a fresh trigger after Escape", async ({ page }) => {
  const { editor, account } = await openWorkspace(page, false, { bot: true });
  const mentions = page.getByTestId("mention-autocomplete-popover");
  const commands = page.getByTestId("slash-autocomplete-popover");
  for (const [trigger, list] of [["@", mentions], ["/", commands]] as const) {
    await editor.fill(trigger);
    await expect(list).toBeVisible();
    await editor.press("Home");
    await expect(list).toBeHidden();
    await editor.press("End");
    await expect(list).toBeVisible();
    await editor.press("Escape");
    await expect(list).toBeHidden();
    await editor.press("Backspace");
    await editor.pressSequentially(trigger);
    await expect(list).toBeVisible();
  }
  await editor.press("Tab");
  await expect(editor).toHaveValue("/summarize ");
  await editor.fill("@");
  await editor.dispatchEvent("compositionstart");
  await expect(mentions).toBeHidden();
  await editor.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await editor.dispatchEvent("compositionend");
  await expect(editor).toHaveValue("@");
  await expect(mentions).toBeVisible();
  await editor.press("Escape");
  await page.getByRole("button", { name: /我的收藏/ }).click();
  await page.getByRole("button", { name: /共同会话/ }).click();
  await expect(editor).toHaveValue("@");
  await expect(mentions).toBeVisible();
  expect(account.writes).toBe(0);
});

test("workspace emoji replaces the selection and mentions preserve line breaks and reply context", async ({ page }) => {
  const { editor, quote, account } = await openWorkspace(page);
  await quote.hover();
  await quote.getByRole("button", { name: "引用回复", exact: true }).click();
  await editor.fill("@\n  下午三点");
  await editor.press("Control+Home");
  await editor.press("ArrowRight");
  await expect(page.getByRole("option", { name: /所有人/ })).toBeVisible();
  await editor.press("Enter");
  await expect(editor).toHaveValue("@所有人 \n  下午三点");
  await page.keyboard.insertText("先旧后");
  await editor.press("ArrowLeft");
  await editor.press("Shift+ArrowLeft");
  await page.getByRole("button", { name: "表情与贴纸", exact: true }).click();
  await page.getByTestId("emote-picker-tab-strip").getByRole("button", { name: "Emoji", exact: true }).click();
  await page.getByRole("button", { name: "笑脸", exact: true }).click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("@所有人 先😀后\n  下午三点");
  await page.keyboard.insertText("。");
  await expect(editor).toHaveValue("@所有人 先😀。后\n  下午三点");
  await expect(page.getByRole("button", { name: "取消回复或编辑" })).toBeVisible();
  expect(account.writes).toBe(0);
});

function waitForRelease() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  return { done, release };
}

async function readDraft(page: Page, userId: string) {
  return page.evaluate((id) => new Promise((resolve, reject) => {
    const db = indexedDB.open("duallane-workspace-v2");
    db.onerror = () => reject(db.error);
    db.onsuccess = () => {
      const read = db.result.transaction("drafts").objectStore("drafts").get([id, "group"]);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
      db.result.close();
    };
  }), userId);
}

test("reply auto-mentions follow the author and cancellation after reload preserves manual text", async ({ page }) => {
  const { editor } = await openWorkspace(page, false, { namesakes: true });
  const reply = async (id: string) => {
    const row = page.locator(`[data-message-id="${id}"]`);
    await row.hover();
    await row.getByRole("button", { name: "引用回复", exact: true }).click();
  };
  const manual = "  @小林\n  我会跟进  ";
  await editor.fill(manual);
  await reply("quote");
  await expect(editor).toHaveValue("@小禾 " + manual);
  await reply("colleague");
  await expect(editor).toHaveValue(manual);
  await reply("bot");
  await editor.press("Control+End");
  await page.keyboard.insertText("\n记得抄送");
  const edited = manual + "\n记得抄送";
  await expect.poll(() => readDraft(page, "A")).toMatchObject({ text: "@小禾 " + edited, replyToMessageId: "bot" });
  await page.reload();
  await expect(editor).toHaveValue("@小禾 " + edited);
  await editor.press("Escape");
  await expect(editor).toHaveValue(edited);
  await expect(page.getByRole("button", { name: "取消回复或编辑" })).toBeHidden();

  await editor.fill("同步一下");
  await reply("quote");
  await reply("bot");
  await expect(editor).toHaveValue("@小禾 同步一下");
  const request = page.waitForRequest("**/api/workspace/messages");
  await editor.press("Enter");
  expect((await request).postDataJSON()).toMatchObject({
    replyToMessageId: "bot", content: { blocks: [
      { type: "mention", userId: "usr_bot_review", label: "小禾" },
      { type: "text", text: " 同步一下" },
    ] },
  });
});

test("new drafts only notify explicitly selected members, even with a uniquely named colleague or a restored draft", async ({ page }) => {
  const { editor } = await openWorkspace(page, false, { namesakes: true });
  await editor.fill("手写 @小林 和 @");
  await page.getByRole("option", { name: /小林/ }).click();
  const text = "手写 @小林 和 @小林 ";
  await expect(editor).toHaveValue(text);
  await expect.poll(() => readDraft(page, "A")).toMatchObject({ text, explicitMentionsOnly: true });
  await page.reload();
  await expect(editor).toHaveValue(text);
  const sent = page.waitForRequest("**/api/workspace/messages");
  await editor.press("Enter");
  expect((await sent).postDataJSON().content.blocks).toEqual([
    { type: "text", text: "手写 @小林 和 " }, { type: "mention", userId: "C", label: "小林" },
  ]);
});

test("same-name member and bot selections survive reload and retry without turning handwritten names into mentions", async ({ page }) => {
  const { editor, quote } = await openWorkspace(page, false, { namesakes: true });
  const bodies: string[] = [];
  await page.route("**/api/workspace/messages", (route) => {
    bodies.push(route.request().postData() || "");
    if (bodies.length === 1) return route.fulfill({ status: 503, json: { error: { message: "暂时断线" } } });
    const request = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { message: {
      id: "sent", authorId: "A", clientMessageId: request.clientMessageId, conversationId: "group",
      plainText: request.content.plainText, content: request.content,
    } } });
  });
  await editor.fill("  @小禾 @陌生人\n  @");
  await page.getByRole("option", { name: /小禾.*BOT/ }).click();
  await quote.getByRole("button", { name: "提及 小禾" }).click();
  await page.locator('[data-message-id="bot"]').getByRole("button", { name: "提及 小禾" }).click();
  const text = "  @小禾 @陌生人\n  @小禾 @小禾 @小禾 ";
  await expect(editor).toHaveValue(text);
  await expect.poll(() => readDraft(page, "A")).toMatchObject({ text });
  await page.reload();
  await expect(editor).toHaveValue(text);
  await editor.press("Enter");
  await editor.fill("稍后发的内容");
  await page.getByRole("button", { name: "发送失败，重试" }).click();
  await expect(page.locator('[data-message-id="sent"]')).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect(JSON.parse(bodies[0]).content.blocks).toEqual([
    { type: "text", text: "@小禾 @陌生人\n  " },
    { type: "mention", userId: "usr_bot_review", label: "小禾" }, { type: "text", text: " " },
    { type: "mention", userId: "B", label: "小禾" }, { type: "text", text: " " },
    { type: "mention", userId: "usr_bot_review", label: "小禾" },
  ]);
  await expect(editor).toHaveValue("稍后发的内容");
});

test("signing out in another tab retires the old account and ignores its delayed 401", async ({ page, context, baseURL }) => {
  await setBrowserAccount(context, baseURL!, "A");
  const old = await openWorkspace(page, true);
  const second = await context.newPage();
  const other = await openWorkspace(second, true);
  await expect.poll(() => old.account.checks).toBeGreaterThan(0);
  const late = waitForRelease();
  const began = waitForRelease();
  const replied = waitForRelease();
  let requestOwner: string | null = null;
  await page.route("**/api/workspace/messages", async (route) => {
    requestOwner = await route.request().headerValue(expectedUser);
    began.release();
    await late.done;
    await route.fulfill({ status: 401, json: { error: { code: "auth.required" } } });
    replied.release();
  });
  await old.editor.fill("发送中的内容");
  await old.editor.press("Enter");
  await began.done;
  expect(requestOwner).toBe("A");
  await old.editor.fill("A 未发送的草稿");
  await expect.poll(() => readDraft(page, "A")).toMatchObject({ text: "A 未发送的草稿" });
  await second.getByRole("button", { name: "个人菜单" }).click();
  await second.getByRole("button", { name: "退出当前账号" }).click();
  const recheck = page.getByRole("button", { name: "重新确认账号" });
  await expect(recheck).toBeVisible();
  await expect(old.editor).toHaveCount(0);
  await setBrowserAccount(context, baseURL!, "B");
  await second.goto("/workspace");
  await expect(other.editor).toHaveValue("");
  await other.editor.fill("B 的新草稿");
  await expect.poll(() => readDraft(second, "B")).toMatchObject({ text: "B 的新草稿" });
  await recheck.click();
  await expect(old.editor).toHaveValue("B 的新草稿");
  await expect.poll(() => old.account.socketUser).toBe("B");
  late.release();
  await replied.done;
  await expect(old.editor).toHaveValue("B 的新草稿");
  await expect(other.editor).toHaveValue("B 的新草稿");
  expect(old.account.checks).toBeLessThanOrEqual(3);
  expect(other.account.checks).toBeLessThanOrEqual(2);
  expect(other.account.writes).toBe(0);
});

test("a cookie change before a tab notification rejects the old sender at the HTTP boundary", async ({ page, context, baseURL }) => {
  await setBrowserAccount(context, baseURL!, "A");
  const old = await openWorkspace(page, true);
  await old.editor.fill("不能转交给新账号");
  await expect(old.editor).toBeFocused();
  await setBrowserAccount(context, baseURL!, "B");
  // A rejected write immediately unmounts the editor. Dispatch one keypress
  // without re-resolving the locator after that successful teardown.
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "重新确认账号" })).toBeVisible();
  expect(old.account.writes).toBe(0);
  expect(old.account.rejectedWrites).toBe(1);
});

test("an ID-only recall removes existing search hits and rejects a late result for a recalled thread", async ({ page }) => {
  const workspace = await openWorkspace(page);
  await expect.poll(() => workspace.account.socketUser).toBe("A");
  const started = waitForRelease();
  const release = waitForRelease();
  const createdAt = new Date().toISOString();
  await page.route("**/api/v1/search?**", async (route) => {
    const late = new URL(route.request().url()).searchParams.get("q") === "更新";
    const hit = { id: late ? "late" : "old", conversationId: "group", threadRootId: "unloaded-root",
      authorId: "B", authorName: "小溪", plainText: "撤回前的正文", createdAt };
    if (late) {
      started.release();
      await release.done;
    }
    return route.fulfill({ json: {
      messages: [hit, { ...hit, id: "keep", threadRootId: undefined, plainText: "保留记录" }],
      files: [{ id: "file", fileName: "撤回前的附件.pdf", conversationId: "group", sourceMessageId: hit.id,
        threadRootId: hit.threadRootId, mimeType: "application/pdf", byteSize: 12, createdAt }],
    } });
  });
  await page.keyboard.press("Control+k");
  const input = page.getByLabel("全局搜索关键词", { exact: true });
  const hits = page.locator("[data-search-hit]");
  await input.fill("记录");
  await expect(hits).toHaveCount(3);
  workspace.recall("old");
  await expect(hits).toHaveCount(1);
  await expect(hits).toContainText("保留记录");
  await input.fill("更新");
  await started.done;
  workspace.recall("unloaded-root");
  workspace.recall("original");
  await expect(workspace.original).toContainText("撤回");
  release.release();
  await expect(hits).toHaveCount(1);
  await expect(hits).toContainText("保留记录");
});

test("a rejected WebSocket hello ends the stale session before any replay", async ({ page }) => {
  const { account, editor } = await openWorkspace(page);
  await expect.poll(() => account.socketUser).toBe("A");
  await editor.fill("被拒绝的旧会话草稿");
  account.rejectSocket();
  await expect(page.getByRole("button", { name: "重新确认账号" })).toBeVisible();
  await expect(editor).toHaveCount(0);
  expect(account.writes).toBe(0);
});

async function startPrivateRoom(page: Page) {
  let privateHeader: string | null = "unexpected";
  await page.route("**/api/p2p/rooms", async (route) => {
    privateHeader = await route.request().headerValue(expectedUser);
    return route.fulfill({ json: { roomId: "localPrivateRoom", maxPeers: 2 } });
  });
  await page.routeWebSocket("**/ws/p2p/**", (socket) => { socket.onMessage(() => {}); });
  await page.keyboard.press("Control+2");
  await page.getByRole("button", { name: "立即创建加密房间" }).click();
  const direct = page.getByLabel("发送端到端加密消息", { exact: true });
  await direct.fill("待传输内容");
  await direct.press("Enter");
  await direct.fill("直连草稿");
  expect(privateHeader).toBeNull();
  return direct;
}

for (const searching of [false, true]) {
  test(`Workspace expiry keeps the private ${searching ? "search query and results" : "reading position and input focus"}`, async ({ page }) => {
    const { account } = await openWorkspace(page);
    await expect.poll(() => account.socketUser).toBe("A");
    const direct = await startPrivateRoom(page);
    const contacts = page.locator('button[aria-label="通讯录"]');
    await expect(contacts).toHaveCount(1);
    const list = page.getByRole("region", { name: "私密直连对话" }).locator("div.overflow-y-auto").first();
    const query = page.getByRole("textbox", { name: "查找直连消息" });
    const results = page.locator("[data-search-hit]");
    let top = 0;
    if (searching) {
      await page.keyboard.press("Control+k");
      await query.fill("待传输");
      await expect(results).toHaveCount(1);
    } else {
      for (let i = 0; i < 18; i++) {
        await direct.fill(`回看消息 ${i} ` + "内容".repeat(36));
        await direct.press("Enter");
      }
      top = await list.evaluate((el) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
        return el.scrollTop;
      });
      expect(top).toBeGreaterThan(100);
      await expect(page.getByRole("button", { name: "回到最新消息" })).toBeVisible();
      await direct.fill("直连草稿");
    }
    account.rejectSocket();
    await expect(contacts).toHaveCount(0);
    if (searching) {
      await expect(query).toBeFocused();
      await expect(query).toHaveValue("待传输");
      await expect(results).toHaveCount(1);
      await expect(results).toContainText("待传输内容");
      await query.press("Escape");
    } else {
      await expect(direct).toBeFocused();
      expect(await list.evaluate((el) => el.scrollTop)).toBe(top);
    }
    await expect(direct).toHaveValue("直连草稿");
    await page.keyboard.press("Control+1");
    await expect(page.getByRole("button", { name: "重新确认账号" })).toBeVisible();
    expect(account.writes).toBe(0);
  });
}

test("explicit account sign-out warns about the private room and clears it only on confirmation", async ({ page }) => {
  await openWorkspace(page);
  const direct = await startPrivateRoom(page);
  const menu = page.getByRole("button", { name: "个人菜单" });
  await menu.click();
  const logout = page.getByRole("button", { name: "退出当前账号" });
  await logout.click();
  const dialog = page.getByRole("dialog", { name: "退出账号并关闭直连房间？" });
  await expect(dialog).toContainText("未完成的传输会中断");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(direct).toHaveValue("直连草稿");
  await expect(page.locator("[data-p2p-message-id]")).toHaveCount(1);
  await logout.click();
  await dialog.getByRole("button", { name: "退出账号并关闭房间" }).click();
  await expect(page.getByRole("button", { name: "立即创建加密房间" })).toBeVisible();
  await expect(page.locator("[data-p2p-message-id]")).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe("");
});

test("a verified sign-out in another tab closes the old account's private room", async ({ page, context, baseURL }) => {
  await setBrowserAccount(context, baseURL!, "A");
  const old = await openWorkspace(page, true);
  const second = await context.newPage();
  await openWorkspace(second, true);
  await expect.poll(() => old.account.checks).toBeGreaterThan(0);
  const direct = await startPrivateRoom(page);
  await second.getByRole("button", { name: "个人菜单" }).click();
  await second.getByRole("button", { name: "退出当前账号" }).click();
  await expect(direct).toHaveCount(0);
  await expect(page.locator("[data-p2p-message-id]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "立即创建加密房间" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
});

test("a failed cross-tab check suspends Workspace but keeps the private room and queue", async ({ page, context, baseURL }) => {
  await setBrowserAccount(context, baseURL!, "A");
  const old = await openWorkspace(page, true);
  const second = await context.newPage();
  await openWorkspace(second, true);
  await expect.poll(() => old.account.checks).toBeGreaterThan(0);
  const direct = await startPrivateRoom(page);
  const checked = old.account.checks;
  old.account.failVerification = true;
  await second.getByRole("button", { name: "个人菜单" }).click();
  await second.getByRole("button", { name: "退出当前账号" }).click();
  await expect.poll(() => old.account.checks).toBeGreaterThan(checked);
  await page.keyboard.press("Control+1");
  await expect(page.getByText(/暂时无法确认账号/)).toBeVisible();
  await expect(old.editor).toHaveCount(0);
  await page.keyboard.press("Control+2");
  await expect(direct).toHaveValue("直连草稿");
  await expect(page.locator("[data-p2p-message-id]")).toHaveCount(1);
  expect(old.account.writes).toBe(0);
});

test("the same browser isolates drafts by verified identity and ignores legacy ownerless records", async ({ page }) => {
  const { account, editor, quote } = await openWorkspace(page);
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const legacy = indexedDB.open("duallane-workspace-v1", 1);
    legacy.onerror = () => reject(legacy.error);
    legacy.onupgradeneeded = () => {
      legacy.result.createObjectStore("drafts", { keyPath: "conversationId" })
        .put({ conversationId: "group", text: "无归属草稿" });
    };
    legacy.onsuccess = () => {
      legacy.result.close();
      resolve();
    };
  }));
  await page.reload();
  await expect(editor).toHaveValue("");
  await quote.hover();
  await quote.getByRole("button", { name: "引用回复", exact: true }).click();
  await editor.fill("");
  await expect.poll(() => readDraft(page, "A")).toMatchObject({ text: "", replyToMessageId: "quote" });
  account.id = "B";
  await page.reload();
  await expect(editor).toHaveValue("");
  const cancelReply = page.getByRole("button", { name: "取消回复或编辑" });
  await expect(cancelReply).toHaveCount(0);
  await editor.fill("B 的草稿");
  await expect.poll(() => readDraft(page, "B")).toMatchObject({ text: "B 的草稿" });
  account.id = "A";
  await page.reload();
  await expect(editor).toHaveValue("");
  await expect(cancelReply).toBeVisible();
  await cancelReply.click();
  await expect.poll(() => readDraft(page, "A")).toBeUndefined();
  await expect.poll(() => readDraft(page, "B")).toMatchObject({ text: "B 的草稿" });
});

test("an unconfirmed logout is visible and retry cannot log out a different account", async ({ page }) => {
  const { account, editor } = await openWorkspace(page);
  let attempts = 0;
  await page.route("**/api/auth/logout", async (route) => {
    attempts++;
    await route.abort("failed");
  });
  await editor.fill("待保护的草稿");
  await page.getByRole("button", { name: "个人菜单" }).click();
  await page.getByRole("button", { name: "退出当前账号" }).click();
  const dialog = page.getByRole("dialog", { name: "服务器尚未确认退出" });
  await expect(dialog).toBeVisible();
  await expect(editor).toHaveCount(0);
  account.id = "B";
  await dialog.getByRole("button", { name: "重试退出" }).click();
  await expect(page.getByRole("dialog", { name: "浏览器账号已切换" })).toBeVisible();
  expect(attempts).toBe(1);
  await page.getByRole("button", { name: "知道了" }).click();
  await expect(page.getByText("待保护的草稿")).toHaveCount(0);
});

const markedReply = {
  plainText: "@小禾 @小禾 @所有人 核对[文件]",
  replyToMessageId: "quote",
  editedAt: "2026-12-10T09:05:00.123456Z",
  content: { blocks: [
    { type: "mention", userId: "B", label: "小禾" }, { type: "text", text: " " },
    { type: "mention", userId: "usr_bot_review", label: "小禾" }, { type: "text", text: " " },
    { type: "mention", userId: "C", label: "所有人" }, { type: "text", text: " **核对**" },
    { type: "attachment", attachmentId: "file" },
  ] },
};

test("editing a marked reply keeps the selected namesake, original member label and Markdown through cancellation and retry", async ({ page }) => {
  const { editor, original, quote } = await openWorkspace(page, false, { namesakes: true, original: markedReply });
  const edits: unknown[] = [];
  await page.route("**/api/v1/messages/original", (route) => {
    edits.push(route.request().postDataJSON());
    return edits.length === 1
      ? route.fulfill({ status: 503, json: { error: { message: "模拟断线" } } })
      : route.fulfill({ json: { ok: true, editedAt: "2026-12-10T09:06:00.234567Z" } });
  });
  const edit = page.getByRole("combobox", { name: "编辑消息" });
  const open = async () => {
    await original.locator('[data-mention-user-id="C"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "编辑消息" }).click();
    await expect(edit).toHaveValue("@小禾 @小禾 @所有人 **核对**");
    await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
    await edit.press("Enter");
    await expect(edit).toBeVisible();
    expect(edits).toHaveLength(0);
    await expect(quote.getByRole("button", { name: "提及 小禾" })).toHaveCount(0);
  };
  await editor.fill("原草稿");
  await open();
  await edit.fill("放弃修改");
  await edit.press("Escape");
  await expect(editor).toHaveValue("原草稿");
  await open();
  await edit.press("Control+Home");
  for (let i = 0; i < 4; i++) await edit.press("Shift+ArrowRight");
  await edit.press("Backspace");
  await edit.press("Control+End");
  await page.keyboard.insertText(" ✅  ");
  await edit.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "编辑未保存" })).toBeVisible();
  await expect(edit).toHaveValue("@小禾 @所有人 **核对** ✅  ");
  await edit.press("Enter");
  await expect(editor).toHaveValue("原草稿");
  expect(edits).toHaveLength(2);
  expect(edits[0]).toEqual(edits[1]);
  expect(edits[1]).toEqual({
    expectedEditedAt: markedReply.editedAt,
    plainText: "@小禾 @所有人 **核对** ✅",
    blocks: [
      ...markedReply.content.blocks.slice(2, 5),
      { type: "text", text: " **核对** ✅" },
    ],
  });
  await expect(original.locator("[data-mention-user-id]")).toHaveText(["@小禾", "@小林"]);
  await expect(original.locator('[data-mention-user-id="usr_bot_review"]')).toBeVisible();
});

test("recovering a marked reply protects the pending draft and keeps original recipients and literal names on reload", async ({ page }) => {
  const blocks = [...markedReply.content.blocks.slice(0, -2), { type: "text", text: " **核对** @小林。" }];
  const { editor, original, quote } = await openWorkspace(page, false, {
    namesakes: true, original: { ...markedReply, content: { blocks } },
  });
  await editor.fill("已有正文");
  await quote.getByRole("button", { name: "提及 小禾" }).click();
  await original.locator('[data-mention-user-id="C"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "撤回消息" }).click();
  const restore = original.getByRole("button", { name: "重新编辑" });
  await restore.click();
  await expect(page.getByText("请先处理输入框中的草稿")).toBeVisible();
  await expect(editor).toHaveValue("已有正文 @小禾 ");
  await editor.fill("");
  await restore.click();
  const text = "@小禾 @小禾 @所有人 **核对** @小林。";
  await expect(editor).toHaveValue(text);
  await expect.poll(() => readDraft(page, "A")).toMatchObject({ text, replyToMessageId: "quote", explicitMentionsOnly: true });
  await page.reload();
  await expect(editor).toHaveValue(text);
  const sent = page.waitForRequest("**/api/workspace/messages");
  await editor.press("Enter");
  expect((await sent).postDataJSON()).toMatchObject({
    replyToMessageId: "quote",
    content: { plainText: text, blocks },
  });
});

test("a personal broadcast recipient at the caret never selects group broadcast, including after a replaced selection", async ({ page }) => {
  const member = { type: "mention", userId: "C", label: "所有人" };
  const { editor, original, account } = await openWorkspace(page, false, {
    namesakes: true, original: { plainText: "@所有人", content: { blocks: [member] } },
  });
  await original.locator('[data-mention-user-id="C"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "撤回消息" }).click();
  await original.getByRole("button", { name: "重新编辑" }).click();
  await expect(editor).toHaveValue("@所有人");
  await editor.press("End");
  await expect(page.getByTestId("mention-autocomplete-popover")).toBeHidden();
  await editor.press("Control+a");
  await page.keyboard.insertText("@所有人 核对");
  const alert = page.getByRole("alert").filter({ hasText: "这处提及会通知所有人" });
  await expect(alert).toBeVisible();
  await editor.press("Enter");
  await expect(editor).toHaveValue("@所有人 核对");
  expect(account.writes).toBe(0);
  await expect.poll(() => readDraft(page, "A")).toMatchObject({ mentions: [{ needsConfirmation: true }] });
  await page.reload();
  await expect(alert).toBeVisible();
  await editor.fill("");
  await expect(alert).toBeHidden();
  await editor.fill("@所有人 公告");
  const sent = page.waitForRequest("**/api/workspace/messages");
  await editor.press("Enter");
  expect((await sent).postDataJSON().content.blocks).toEqual([{ type: "text", text: "@所有人 公告" }]);
});

test("a concurrent edit leaves the source draft visible and a replaced personal mention cannot broadcast", async ({ page }) => {
  const { original, editor } = await openWorkspace(page, false, { namesakes: true, original: markedReply });
  const edits: unknown[] = [];
  await page.route("**/api/v1/messages/original", (route) => {
    edits.push(route.request().postDataJSON());
    if (edits.length === 2) {
      return route.fulfill({ json: { ok: true, plainText: "更改", editedAt: "2026-12-10T09:05:00.123458Z" } });
    }
    return route.fulfill({ status: 409, json: { error: { code: "v1.message_changed", message: "conflict" } } });
  });
  await original.locator('[data-mention-user-id="C"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "编辑消息" }).click();
  const edit = page.getByRole("combobox", { name: "编辑消息" });
  await edit.press("Control+a");
  await page.keyboard.insertText("@所有人 更改");
  await edit.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "这处提及会通知所有人" })).toBeVisible();
  expect(edits).toHaveLength(0);
  await edit.fill("更改");
  await edit.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "其他设备" })).toBeVisible();
  await expect(edit).toHaveValue("更改");
  expect(edits).toEqual([{
    expectedEditedAt: markedReply.editedAt, plainText: "更改", blocks: [{ type: "text", text: "更改" }],
  }]);
  await edit.press("Enter");
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  const revision = "2026-12-10T09:05:00.123457Z";
  let refreshes = 0;
  await page.route("**/group/messages?**", (route) => {
    expect(new URL(route.request().url()).searchParams.get("around")).toBe("original");
    if (++refreshes === 1) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: { messages: [{
      id: "original", conversationId: "group", authorId: "A", plainText: "另端原文[文件]", editedAt: revision,
      createdAt: "2026-12-10T09:04:00Z", content: { blocks: [{ type: "text", text: "**另端原文**" }] },
    }] } });
  });
  const compare = page.getByRole("button", { name: "核对原文" });
  await compare.click();
  await expect(page.getByRole("alert").filter({ hasText: "无法获取最新原文" })).toBeVisible();
  await expect(edit).toHaveValue("更改");
  await compare.click();
  const review = page.getByRole("dialog", { name: "核对原文" });
  await expect(review).toContainText("**另端原文**");
  await expect(review.getByText("更改", { exact: true })).toBeVisible();
  await review.getByRole("button", { name: "保留修改继续编辑" }).click();
  await expect(edit).toHaveValue("更改");
  expect(edits).toHaveLength(1);
  await edit.press("Enter");
  await expect(editor).toHaveValue("");
  expect(edits[1]).toEqual({ plainText: "更改", expectedEditedAt: revision });
});

test("a newer edit on the socket offers comparison before Save without replacing the draft", async ({ page }) => {
  const { account, original, editElsewhere } = await openWorkspace(page, false, { original: {
    plainText: "配文[文件]", content: { blocks: [{ type: "text", text: "配文" }] },
    attachments: [{ id: "plan", fileName: "流程表.pdf", byteSize: 420, mimeType: "application/pdf" }],
  } });
  await expect.poll(() => account.socketUser).toBe("A");
  let requests = 0;
  await page.route("**/api/v1/messages/original", (route) => {
    requests++;
    return route.fulfill({ json: { ok: true } });
  });
  await original.getByText("配文", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "编辑消息" }).click();
  const edit = page.getByRole("combobox", { name: "编辑消息" });
  await expect(edit).toHaveValue("配文");
  await expect(page.getByText("保留 1 个附件", { exact: true })).toBeVisible();
  await edit.fill("更新好了，签到留十分钟，问答留十五分钟。");
  editElsewhere({
    id: "original", authorId: "A", conversationId: "group", plainText: "更新好了，签到提前到一点四十，问答留十分钟。[文件]",
    content: { blocks: [{ type: "text", text: "更新好了，签到提前到一点四十，问答留十分钟。" }] },
    createdAt: "2026-12-10T09:04:00Z", editedAt: "2026-12-10T09:05:00.123456Z",
  });
  await expect(page.getByRole("alert").filter({ hasText: "其他设备" })).toBeVisible();
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  await edit.press("Enter");
  await expect(edit).toHaveValue("更新好了，签到留十分钟，问答留十五分钟。");
  await page.getByRole("button", { name: "核对原文" }).click();
  const review = page.getByRole("dialog", { name: "核对原文" });
  await expect(review).toContainText("更新好了，签到提前到一点四十，问答留十分钟。");
  await expect(review).toContainText("更新好了，签到留十分钟，问答留十五分钟。");
  const compareBody = review.getByRole("region", { name: "两个版本的内容" });
  const accept = review.getByRole("button", { name: "保留修改继续编辑" });
  for (const size of [{ width: 1280, height: 760 }, { width: 320, height: 360 }]) {
    await page.setViewportSize(size);
    await expect(accept).toBeInViewport({ ratio: 1 });
    if (size.width === 320) {
      const close = review.getByRole("button", { name: "关闭弹窗" });
      // Measure the layout target, independent of the dialog's opening transform.
      expect(await close.evaluate((el) => Math.min(el.offsetWidth, el.offsetHeight))).toBeGreaterThanOrEqual(44);
      expect(await compareBody.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    }
    const metrics = await review.evaluate((dialog) => {
      const frame = dialog.getBoundingClientRect();
      const title = dialog.querySelector("h2")!.getBoundingClientRect();
      const caption = dialog.querySelector("h3")!.getBoundingClientRect();
      const primary = [...dialog.querySelectorAll("button")].find((el) => el.textContent === "保留修改继续编辑")!.getBoundingClientRect();
      return {
        alignment: Math.abs(title.left - caption.left),
        inset: Math.min(caption.left - frame.left, frame.right - primary.right, frame.bottom - primary.bottom),
        overflow: dialog.scrollWidth - dialog.clientWidth,
      };
    });
    expect(metrics.alignment).toBeLessThanOrEqual(1);
    expect(metrics.inset).toBeGreaterThanOrEqual(12);
    expect(metrics.overflow).toBe(0);
  }
  await compareBody.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(review.getByText("更新好了，签到留十分钟，问答留十五分钟。", { exact: true })).toBeInViewport();
  await expect(accept).toBeInViewport({ ratio: 1 });
  expect(requests).toBe(0);
});

test("a failed edit or delayed save never erases the regular draft or newer edit text", async ({ page }) => {
  const { editor, original } = await openWorkspace(page);
  const save = waitForRelease();
  let attempts = 0;
  await page.route("**/api/v1/messages/original", async (route) => {
    if (++attempts === 1) return route.fulfill({ status: 503, json: { error: { message: "模拟断线" } } });
    await save.done;
    return route.fulfill({ json: { ok: true } });
  });
  await editor.fill("原草稿");
  await original.getByText("已发送的原文", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "编辑消息" }).click();
  const edit = page.getByRole("combobox", { name: "编辑消息" });
  await edit.fill(" 已发送的原文  ");
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  await edit.press("Enter");
  await edit.fill("准备保存的修改");
  await edit.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "编辑未保存" })).toBeVisible();
  await expect(original).toContainText("已发送的原文");
  await expect(edit).toHaveValue("准备保存的修改");
  await edit.press("Enter");
  await expect.poll(() => attempts).toBe(2);
  await edit.fill("仍在编辑的内容");
  save.release();
  await expect(original).toContainText("准备保存的修改");
  await expect(edit).toHaveValue("仍在编辑的内容");
  await edit.press("Escape");
  await expect(editor).toHaveValue("原草稿");
});

test("failed sends retry once with the same body and keep newer input", async ({ page }) => {
  const { editor, quote } = await openWorkspace(page);
  const first = waitForRelease();
  const bodies: string[] = [];
  await page.route("**/api/workspace/messages", async (route) => {
    const request = route.request();
    const body = request.postDataJSON();
    bodies.push(request.postData() || "");
    if (bodies.length === 1) {
      await first.done;
      return route.fulfill({ status: 503, json: { error: { message: "模拟断线" } } });
    }
    return route.fulfill({ status: 201, json: {
      message: { id: "sent", authorId: "A", clientMessageId: body.clientMessageId,
        conversationId: "group", plainText: body.content.plainText },
    } });
  });
  await quote.hover();
  await quote.getByRole("button", { name: "引用回复", exact: true }).click();
  await editor.fill("将要重试的消息");
  await editor.press("Enter");
  await expect(editor).toHaveValue("");
  await editor.fill("发送中继续输入");
  first.release();
  await page.getByRole("button", { name: "发送失败，重试" }).click();
  await expect(page.locator('[data-message-id="sent"]')).toContainText("将要重试的消息");
  await expect(editor).toHaveValue("发送中继续输入");
  expect(JSON.parse(bodies[0]).replyToMessageId).toBe("quote");
  expect(bodies).toHaveLength(2);
  expect(bodies[0] === bodies[1]).toBe(true);
});

test("a failed file does not discard uploaded siblings or a long pasted draft", async ({ page }) => {
  const { editor } = await openWorkspace(page);
  let rejected = true;
  await page.route("**/api/workspace/files/uploads/reserve", (route) => {
    const body = route.request().postDataJSON();
    if (rejected && body.fileName !== "kept.txt") return route.fulfill({ json: { status: "rejected" } });
    return route.fulfill({ json: {
      status: "reserved",
      attachment: { id: body.fileName, fileName: body.fileName, mimeType: body.mimeType, byteSize: body.byteSize },
      upload: { id: "upload", mode: "single", partCount: 1 },
    } });
  });
  await page.getByLabel("选择共享空间上传文件").setInputFiles(
    ["kept.txt", "blocked.txt"].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("sample") }))
  );
  await expect(page.getByRole("alert")).toContainText("1 个文件未上传");
  await expect(page.getByRole("button", { name: "移除待发附件 kept.txt" })).toBeVisible();
  const pasted = "稿".repeat(6200);
  await editor.fill("前文");
  await editor.press("End");
  await editor.evaluate((el, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
  }, pasted);
  await page.keyboard.insertText(pasted);
  await page.keyboard.insertText("后文");
  const convert = page.getByRole("button", { name: "转为 .txt 附件发送" });
  await convert.click();
  await expect(page.getByRole("alert")).toContainText("配额不足");
  await expect(editor).toHaveValue("前文" + pasted + "后文");
  rejected = false;
  await convert.click();
  await expect(editor).toHaveValue("前文后文");
  await expect(page.getByRole("button", { name: /移除待发附件 snippet-/ })).toBeVisible();
});

test("compact emoji picker keeps touch targets, active packs and recent picks within reach", async ({ page }) => {
  const { editor } = await openWorkspace(page);
  await page.setViewportSize({ width: 320, height: 560 });
  const trigger = page.getByRole("button", { name: "表情与贴纸", exact: true });
  const strip = page.getByRole("group", { name: "表情分类" });
  const grid = page.getByRole("region", { name: "表情列表" });
  const emoji = strip.getByRole("button", { name: "Emoji", exact: true });
  const search = page.getByLabel("搜索表情与贴纸", { exact: true });
  const first = grid.getByRole("button", { name: "笑脸", exact: true });
  const checkTargets = async () => {
    await expect.poll(() => strip.or(grid).locator("button").evaluateAll((buttons) =>
      buttons.length > 0 && buttons.every((button) => {
        const { width, height } = button.getBoundingClientRect();
        return Math.min(width, height) >= 43.9;
      }))).toBe(true);
    expect(await grid.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  };

  await trigger.click();
  await expect(strip).toBeVisible();
  await expect(search).not.toBeFocused();
  await expect(emoji).toHaveAttribute("aria-pressed", "true");
  await expect(first).toBeInViewport({ ratio: 0.99 });
  await checkTargets();
  await grid.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const last = strip.getByRole("button").last();
  await last.click();
  await expect(last).toHaveAttribute("aria-pressed", "true");
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect.poll(() => grid.evaluate((el) => el.scrollTop)).toBe(0);
  await emoji.click();
  await first.click();
  await expect(editor).toHaveValue("😀");
  await page.keyboard.press("Escape");
  await expect(strip).toBeHidden();
  await trigger.click();
  const recent = page.getByRole("group", { name: "最近使用" });
  await expect(recent.getByRole("button").first()).toHaveText("😀");
  await checkTargets();
  await strip.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(grid.getByRole("button", { name: "上传贴纸" })).toBeVisible();
});

test("emoji picker honors an explicit favorites-first order even when empty", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("duallane:v1:emote-tab-order", JSON.stringify(["favorites", "emoji"]));
  });
  await openWorkspace(page);
  await page.getByRole("button", { name: "表情与贴纸", exact: true }).click();
  const strip = page.getByRole("group", { name: "表情分类" });
  await expect(strip.getByRole("button", { name: "收藏", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "表情列表" }).getByRole("button", { name: "上传贴纸" })).toBeVisible();
});
