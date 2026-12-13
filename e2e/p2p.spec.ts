import { expect, test, type Page } from "@playwright/test";

async function createRoom(page: Page) {
  await page.goto("/");
  await page.getByTestId("home-card-direct").click();
  await expect.poll(() => /^\/direct\/[A-Za-z0-9_-]+$/.test(new URL(page.url()).pathname) && new URL(page.url()).hash.startsWith("#k=")).toBe(true);
  await expect(page.getByTestId("p2p-peer-status")).toContainText("等待对端加入");
  return page.url();
}

async function send(page: Page, text: string) {
  const input = page.getByLabel("发送端到端加密消息", { exact: true });
  await input.fill(text);
  await input.press("Enter");
}

test("changing a private invitation keeps queued text, files and draft until confirmed", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let sockets = 0;
  await page.route("**/api/p2p/rooms", (route) => route.fulfill({ json: { roomId: "privateTestRoom", maxPeers: 2 } }));
  await page.routeWebSocket("**/ws/p2p/**", (socket) => {
    sockets++;
    socket.onMessage(() => {});
  });
  await page.goto("/direct");
  await page.getByRole("button", { name: "新建房间", exact: true }).click();
  const draft = page.getByLabel("发送端到端加密消息", { exact: true });
  await send(page, "等待中的直连消息");
  await page.getByLabel("选择端到端加密传输文件").setInputFiles({
    name: "queue.txt", mimeType: "text/plain", buffer: Buffer.from("temporary"),
  });
  const rows = page.locator("[data-p2p-message-id]");
  await expect(rows).toHaveCount(2);
  await draft.fill("当前房间的草稿");
  const original = page.url();
  const originalRoom = () => page.url() === original;
  const dialog = page.getByRole("dialog", { name: "退出当前房间并加入邀请？" });
  for (const hash of ["k=bad!", "k=" + "B".repeat(43), "k=", "k=" + "A".repeat(43) + "&k=bad"]) {
    await page.evaluate((next) => { location.hash = next; }, hash);
    await expect.poll(originalRoom).toBe(true);
    await expect(dialog).toHaveCount(0);
  }
  await page.evaluate(() => {
    history.pushState(null, "", location.pathname.replace("/direct/", "/r/") + "?via=history" + location.hash);
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect.poll(originalRoom).toBe(true);
  await expect(dialog).toHaveCount(0);
  const changeKey = () => page.evaluate(() => { location.hash = "k=" + "A".repeat(43); });
  await changeKey();
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText(/#k=|queue\.txt|当前房间的草稿|等待中的直连消息/);
  expect(originalRoom()).toBe(true);
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("当前房间的草稿");
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toContainText("queue.txt");
  expect(sockets).toBe(1);

  // A real history traversal may fire both popstate and hashchange.
  await page.evaluate(() => {
    history.pushState(null, "", "/r/anotherRoom#k=" + "A".repeat(22));
    history.pushState(null, "", location.origin + "/direct");
    history.back();
  });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(originalRoom()).toBe(true);
  await expect(rows).toHaveCount(2);
  await changeKey();
  await dialog.getByRole("button", { name: "退出并加入" }).click();
  await expect.poll(() => sockets).toBe(2);
  await expect(draft).toHaveValue("");
  await expect(rows).toHaveCount(0);
  expect(await page.evaluate(() => location.hash === "#k=" + "A".repeat(43))).toBe(true);
});

test("private emoji inserts at the caret and IME confirmation never queues a draft", async ({ page }) => {
  await createRoom(page);
  const input = page.getByLabel("发送端到端加密消息", { exact: true });
  await input.fill("前后");
  await input.press("ArrowLeft");
  await page.getByRole("button", { name: "表情与贴纸", exact: true }).click();
  await page.getByTestId("emote-picker-tab-strip").getByRole("button", { name: "Emoji", exact: true }).click();
  await page.getByRole("button", { name: "笑脸", exact: true }).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("前😀后");
  await page.keyboard.insertText("中");
  await expect(input).toHaveValue("前😀中后");
  await input.dispatchEvent("compositionstart");
  await input.press("Enter");
  await input.dispatchEvent("compositionend");
  await expect(input).toHaveValue("前😀中后");
  await expect(page.locator("[data-p2p-message-id]")).toHaveCount(0);
  await input.press("Enter");
  await expect(page.locator('[data-delivery-status="queued"]').filter({ hasText: "前😀中后" })).toHaveCount(1);
  await expect(input).toHaveValue("");
});

test("private active sends return to latest while incoming messages preserve history", async ({ page, browser }) => {
  const guestContext = await browser.newContext();
  const guest = await guestContext.newPage();
  try {
    await guest.goto(await createRoom(page));
    await expect(page.getByTestId("p2p-peer-status")).toContainText("对端已连接");
    await expect(guest.getByTestId("p2p-peer-status")).toContainText("对端已连接");
    for (let index = 0; index < 35; index += 1) {
      const text = `供阅读的直连历史 ${index}`;
      await send(guest, text);
      await expect(page.getByText(text, { exact: true })).toHaveCount(1);
    }
    const list = page.getByRole("region", { name: "私密直连对话" }).locator("div.overflow-y-auto").first();
    const gap = () => list.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await list.hover();
    await page.mouse.wheel(0, -650);
    await expect.poll(gap).toBeGreaterThan(300);
    const top = await list.evaluate(element => element.scrollTop);
    await send(guest, "阅读期间对方的新消息");
    await expect(page.getByText("阅读期间对方的新消息", { exact: true })).toHaveCount(1);
    await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(top);
    await send(page, "主动发送后看最新消息");
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await expect(guest.getByText("主动发送后看最新消息", { exact: true })).toHaveCount(1);

    let workspaceSearches = 0;
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/api/v1/search") workspaceSearches += 1;
    });
    await page.keyboard.press("Control+k");
    const search = page.getByRole("textbox", { name: "查找直连消息" });
    await search.fill("供阅读的直连历史");
    const results = page.locator("[data-search-hit]");
    await expect(results).toHaveCount(30);
    await expect(page.getByText("找到 35 条结果")).toBeVisible();
    await expect(results.first()).toContainText("供阅读的直连历史 34");
    const more = page.getByRole("button", { name: "查看更多", exact: true });
    await more.focus();
    await more.press("Enter");
    await expect(results).toHaveCount(35);
    await expect(results.nth(30)).toBeFocused();
    await expect(more).toHaveCount(0);
    await search.fill("供阅读的直连历史 0");
    await expect(results).toHaveCount(1);
    await search.fill("供阅读的直连历史");
    await expect(results).toHaveCount(30);
    await search.fill("供阅读的直连历史 0");
    await expect(page.locator("[data-search-hit]")).toHaveCount(1);
    await search.press("Enter");
    await expect(search).toBeHidden();
    await expect(page.getByText("供阅读的直连历史 0", { exact: true })).toBeInViewport();
    await expect.poll(gap).toBeGreaterThan(300);
    expect(workspaceSearches).toBe(0);
  } finally {
    await guestContext.close();
  }
});

test("joining peer and delivery receipts keep the reader in queued history until they return to latest", async ({ page, browser }) => {
  await page.setViewportSize({ width: 390, height: 680 });
  const room = await createRoom(page);
  const input = page.getByLabel("发送端到端加密消息", { exact: true });
  const list = page.getByRole("region", { name: "私密直连对话" }).locator("div.overflow-y-auto").first();
  const rows = list.locator("[data-p2p-message-id]");
  const gap = () => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  for (let index = 0; index < 12; index += 1) {
    await send(page, "排队中的直连消息 " + index + "，这是第一行。对端加入后再一起送达。");
  }
  await expect(list.locator('[data-delivery-status="queued"]')).toHaveCount(12);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await list.evaluate((el) => { el.scrollTop = 0; });
  await expect.poll(gap).toBeGreaterThan(300);
  await input.fill("正在整理之前的内容");
  const guest = await browser.newContext();
  try {
    const peer = await guest.newPage();
    await peer.goto(room);
    await expect(page.getByTestId("p2p-peer-status")).toContainText("对端已连接");
    await expect(peer.locator("[data-p2p-message-id]")).toHaveCount(12);
    await expect(list.locator('[data-delivery-status="delivered"]')).toHaveCount(12);
    await expect(rows.first()).toBeInViewport();
    expect(await list.evaluate((el) => el.scrollTop)).toBe(0);

    const latest = page.getByRole("button", { name: "回到最新消息" });
    await latest.click();
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await expect(latest).toBeHidden();
    await expect(input).toHaveValue("正在整理之前的内容");
    await page.setViewportSize({ width: 320, height: 568 });
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await expect(latest).toBeHidden();
    await expect(input).toHaveValue("正在整理之前的内容");
    await input.clear();
    await expect(input).toHaveAttribute("placeholder", "直连消息");
  } finally {
    await guest.close();
  }
});

test("narrow private chat offers local touch search without leaving the room or sending the draft", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await createRoom(page);
  const room = page.getByRole("region", { name: "私密直连对话" });
  const field = room.getByRole("textbox", { name: "发送端到端加密消息" });
  await expect(field).toHaveAttribute("placeholder", "连接后发送");
  await send(page, "本机房间待发送的消息");
  await expect(room.locator('[data-delivery-status="queued"]')).toHaveCount(1);
  await field.fill("下一条保留为草稿");
  const opener = room.getByRole("button", { name: "查找直连消息", exact: true });
  const dialog = page.getByRole("dialog", { name: "查找直连消息" });
  let workspaceRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/search") workspaceRequests++;
  });
  await expect(opener).toBeVisible();
  const box = await opener.boundingBox();
  expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
  await opener.click();
  const query = dialog.getByRole("textbox", { name: "查找直连消息" });
  await expect(query).toBeFocused();
  await query.fill("仅本地关键词");
  await expect(dialog.getByText("当前房间中没有找到匹配的内容")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(query).toHaveValue("");
  await query.fill("本机房间");
  await dialog.locator("[data-search-hit]").click();
  await expect(dialog).toBeHidden();
  await expect(room.getByText("本机房间待发送的消息", { exact: true })).toBeInViewport();
  await expect(field).toHaveValue("下一条保留为草稿");
  expect(workspaceRequests).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});

test("returning to the private list keeps the draft and explicit exit clears the room", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createRoom(page);
  const input = page.getByLabel("发送端到端加密消息", { exact: true });
  await input.fill("仍在当前会话中的草稿");
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await expect(page).toHaveURL(/\/direct$/);
  await page.getByRole("button", { name: /房间 #/ }).click();
  await expect(input).toHaveValue("仍在当前会话中的草稿");
  await input.press("Enter");
  await expect(page.locator("[data-p2p-message-id]").filter({ hasText: "仍在当前会话中的草稿" })).toHaveCount(1);
  await input.fill("取消后仍保留");
  const leave = page.getByRole("button", { name: "退出直连房间", exact: true });
  await leave.click();
  const confirm = page.getByRole("dialog", { name: "退出当前直连房间？" });
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(leave).toBeFocused();
  await expect(input).toHaveValue("取消后仍保留");
  await expect(page.locator("[data-p2p-message-id]")).toHaveCount(1);
  await leave.click();
  await confirm.getByRole("button", { name: "确认退出" }).click();
  await expect(page).toHaveURL(/\/direct$/);
  await expect(page.getByRole("button", { name: /房间 #/ })).toHaveCount(0);
  await expect(page.locator("[data-p2p-message-id]")).toHaveCount(0);
});
