import { expect, test, type Page } from "@playwright/test";

// Deliberately synthetic HTTP responses make retries, late pages and identity
// boundaries deterministic. The Go browser project covers real persistence.
const date = (i: number) => new Date(Date.UTC(2026, 10, 14, 8, i)).toISOString();
const row = (i: number) => ({
  id: "m" + i, conversationId: "team", authorId: "peer", authorName: "木棉",
  plainText: "会议记录 " + i, createdAt: date(i),
});

async function open(page: Page, options: { file?: boolean; outgoingReply?: boolean } = {}) {
  const requests = { queries: [] as string[], around: 0, forwarded: [] as unknown[], thread: 0 };
  await page.routeWebSocket("**/ws/**", (socket) => { socket.onMessage(() => {}); });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    const fail = () => route.fulfill({ status: 503, json: { error: { code: "test.unavailable" } } });
    if (url.pathname.endsWith("/bootstrap")) {
      return json({
        auth: { currentUser: { id: "me", displayName: "小禾", role: "member" } }, preferences: {},
        conversations: [
          { id: "team", type: "group", title: "六月计划", memberIds: ["me", "peer"] },
          { id: "saved", type: "saved", memberIds: ["me"] },
        ],
      });
    }
    if (url.pathname === "/api/p2p/rooms") return json({ roomId: "localPrivateRoom", maxPeers: 2 });
    if (url.pathname === "/api/v1/search") {
      const q = url.searchParams.get("q") || "";
      requests.queries.push(q);
      if (q === "重试关键词" && requests.queries.filter((value) => value === q).length === 1) return fail();
      if (q === "附件") {
        return json({ messages: [], files: [{ id: "file", fileName: "会议附件.pdf", sourceMessageId: "r24",
          threadRootId: "m12", conversationId: "team", byteSize: 220, createdAt: date(24) }] });
      }
      return json({ messages: [{ ...row(12), plainText: q + " 的会议记录" }], files: [] });
    }
    if (url.pathname.endsWith("/team/messages")) {
      if (url.searchParams.has("before")) return json({ messages: [] });
      if (url.searchParams.get("around") === "m12") {
        requests.around++;
        return json({ messages: [row(11), row(12), row(13)] });
      }
      if (url.searchParams.get("after") === "m13") {
        return json({ messages: [row(14), row(15), row(16)] });
      }
      const middle = options.file ? {
        ...row(17),
        ...(options.outgoingReply && {
          authorId: "me", authorName: "小禾", replyToMessageId: "m16", editedAt: date(18),
        }),
        attachments: [{
          id: "file", fileName: "会议记录终版.pdf", mimeType: "application/pdf", byteSize: 2180,
        }],
      } : row(17);
      return json({ messages: [row(16), middle, row(18)] });
    }
    if (url.pathname.endsWith("/m12/thread")) {
      requests.thread++;
      return json({ rootMessageId: "m12", replyCount: 27, replies: Array.from({ length: 27 }, (_, i) => ({
        ...row(i), id: "r" + i, threadRootId: "m12", plainText: "会议回复 " + i, alsoSendToChannel: false,
      })) });
    }
    if (url.pathname === "/api/v1/messages/forward") {
      requests.forwarded.push(route.request().postDataJSON());
      return requests.forwarded.length === 1 ? fail() : json({ createdIds: ["new"] });
    }
    return json({ ok: true });
  });
  await page.goto("/workspace");
  await expect(page.locator('[data-message-id="m18"]')).toBeVisible();
  return requests;
}

async function search(page: Page, term: string) {
  await page.keyboard.press("Control+k");
  const input = page.getByLabel("全局搜索关键词", { exact: true });
  await input.fill(term);
  return input;
}

for (const [preference, accent] of [["dark", "graphite"], ["light", "copper"]] as const) {
  test(`an edited reply exposes readable quote, file and receipt without hover in ${preference} mode`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 660 });
    await page.addInitScript((appearance) => {
      localStorage.setItem("duallane-v1-appearance", JSON.stringify(appearance));
    }, { preference, accent, reducedMotion: true });
    await open(page, { file: true, outgoingReply: true });
    const item = page.locator('[data-message-id="m17"]');
    const quote = item.getByRole("button", { name: /回复 木棉/ });
    const file = item.getByRole("button", { name: "查看附件 会议记录终版.pdf" });
    await expect(quote).toContainText("会议记录 16");
    await expect(file).toContainText("2.1 KB");
    await expect(item.getByRole("img", { name: "已发送" })).toBeVisible();
    await expect(item.getByText("已编辑", { exact: true })).toBeVisible();
    await expect(item.locator("time")).toHaveCount(1);
    await expect(item.locator("time")).toHaveCSS("opacity", "1");
    expect((await quote.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await file.getByText("会议记录终版.pdf").evaluate((name) =>
      name.scrollWidth <= name.clientWidth && name.scrollHeight <= name.clientHeight + 1)).toBe(true);
    // Use the browser's computed colors so inherited on-accent text, alpha and
    // nested card backgrounds are checked together, not only the palette.
    for (const label of [quote.getByText("会议记录 16"), file.getByText("2.1 KB")]) {
      const contrast = await label.evaluate((el) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        const paint = (color: string) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
        const luminance = () => {
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)).map((n) => {
            const c = n / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const chain: CSSStyleDeclaration[] = [];
        for (let node: Element | null = el; node; node = node.parentElement) chain.unshift(getComputedStyle(node));
        for (const style of chain) paint(style.backgroundColor);
        const bg = luminance();
        ctx.globalAlpha = chain.reduce((alpha, style) => alpha * Number(style.opacity), 1);
        paint(getComputedStyle(el).color);
        const text = luminance();
        return (Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05);
      });
      expect(contrast).toBeGreaterThanOrEqual(4.5);
    }
    expect(await item.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await quote.focus();
    await quote.press("Enter");
    await expect(page.locator('[data-message-id="m16"]')).toBeInViewport();
  });
}

test("a failed search retries the same term, then navigates by keyboard and joins disjoint pages", async ({ page }) => {
  const requests = await open(page);
  const input = await search(page, "重试关键词");
  await expect(page.getByText("搜索暂时不可用")).toBeVisible();
  await page.getByRole("button", { name: "重试", exact: true }).click();
  const match = page.locator("[data-search-hit]").first();
  await expect(match).toContainText("重试关键词 的会议记录");
  await input.press("ArrowDown");
  await expect(match).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-message-id="m12"]')).toBeInViewport();
  const fillGap = page.getByRole("button", { name: "继续加载后续消息" });
  await fillGap.click();
  await expect(fillGap).toHaveCount(0);
  expect(await page.locator("[data-message-id]").evaluateAll((all) => all.map((e) => e.getAttribute("data-message-id"))))
    .toEqual(["m11", "m12", "m13", "m14", "m15", "m16", "m17", "m18"]);
  expect(requests.queries).toEqual(["重试关键词", "重试关键词"]);
  expect(requests.around).toBe(1);
});

test("a rejected thread-only reply keeps its draft and never widens its audience automatically", async ({ page }) => {
  await open(page);
  const sends: unknown[] = [];
  await page.route("**/api/v1/messages/m12/thread", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sends.push(route.request().postDataJSON());
    if (sends.length === 1) {
      return route.fulfill({ status: 409, json: { error: { code: "v1.thread_retention", message: "conflict" } } });
    }
    return route.fulfill({ status: 201, json: {
      ...row(28), id: "r28", authorId: "me", threadRootId: "m12", plainText: "待确认", alsoSendToChannel: true,
    } });
  });
  await search(page, "附件");
  await page.locator("[data-search-hit]").first().click();
  const editor = page.getByLabel("回复话题", { exact: true });
  const share = page.getByRole("switch", { name: "同时发送到主会话" });
  const submit = page.getByRole("button", { name: "发送话题回复" });
  await editor.fill("待确认");
  await submit.click();
  const warning = page.getByRole("alert").filter({ hasText: "回复未发送。会话已达保留上限" });
  await expect(warning).toBeVisible();
  await expect(editor).toHaveValue("待确认");
  await expect(share).not.toBeChecked();
  expect(sends).toEqual([{ plainText: "待确认", alsoSendToChannel: false }]);
  await share.click();
  await expect(warning).toHaveCount(0);
  expect(sends).toHaveLength(1);
  await submit.click();
  await expect(editor).toHaveValue("");
  expect(sends[1]).toEqual({ plainText: "待确认", alsoSendToChannel: true });
});

test("a file in a private thread selects the exact reply with live context and keeps its draft", async ({ page }) => {
  const requests = await open(page);
  const input = await search(page, "附件");
  await expect(page.locator("[data-search-hit]")).toContainText("会议附件.pdf");
  await expect(page.locator("[data-search-hit]")).toContainText("六月计划");
  await expect(page.locator("[data-search-hit]")).toContainText("220 B");
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await expect(input).toBeVisible();
  await input.press("Enter");
  const reply = page.locator('[data-thread-reply="r24"]');
  await expect(reply).toHaveAttribute("aria-current", "true");
  await expect(reply).toBeInViewport();
  await expect(page.locator('[data-message-id="r24"]')).toHaveCount(0);
  expect(requests.thread).toBe(1);
  const editor = page.getByLabel("回复话题", { exact: true });
  await editor.fill("我会继续编辑");
  const back = page.getByRole("button", { name: "返回搜索结果" });
  await expect(back).toHaveCount(1);
  await back.click();
  await expect(input).toHaveValue("附件");
  await expect(page.locator("[data-search-hit]")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editor).toHaveValue("我会继续编辑");
  await page.getByRole("button", { name: "关闭检查器" }).click();
  await search(page, "附件");
  await page.locator("[data-search-hit]").first().click();
  await expect(editor).toHaveValue("我会继续编辑");
});

test("conversation search ignores extra kinds and foreign rooms in a mixed response", async ({ page }) => {
  await open(page);
  await page.route("**/api/v1/search?**", (route) => route.fulfill({ json: {
    messages: [{ ...row(4), plainText: "周报正文" }, { ...row(5), conversationId: "saved", plainText: "其他会话的周报" }],
    files: [
      { id: "f1", fileName: "周报.pdf", sourceMessageId: "m4", conversationId: "team", byteSize: 420, createdAt: date(4) },
      { id: "f2", fileName: "其他会话的周报.pdf", sourceMessageId: "m5", conversationId: "saved", byteSize: 420, createdAt: date(5) },
    ],
  } }));
  await page.getByRole("button", { name: "搜索本会话聊天记录" }).click();
  const hits = page.locator("[data-search-hit]");
  await page.getByRole("radio", { name: "文件", exact: true }).click();
  await page.getByLabel("搜索本会话关键词", { exact: true }).fill("周报");
  await expect(hits).toHaveCount(1);
  await expect(hits).toContainText("周报.pdf");
  await page.getByRole("radio", { name: "消息", exact: true }).click();
  await expect(hits).toHaveCount(1);
  await expect(hits).toContainText("周报正文");
  await page.getByRole("radio", { name: "全部", exact: true }).click();
  await expect(hits).toHaveCount(2);
  await expect(page.getByRole("dialog")).not.toContainText("其他会话");
});

test("returning to a paged file search restores scope, keyboard focus and scroll at 320px", async ({ page }) => {
  await open(page);
  await page.setViewportSize({ width: 320, height: 568 });
  const files = Array.from({ length: 37 }, (_, i) => ({
    id: "file" + i, fileName: "议程" + i + ".pdf", sourceMessageId: "m17",
    conversationId: "team", byteSize: 2048, createdAt: date(i),
  }));
  let refreshed = false;
  await page.route("**/api/v1/search?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("offset"));
    const filtered = params.get("scope") === "files" && params.get("conversationId") === "team";
    const visible = refreshed ? files.slice(1) : files;
    return route.fulfill({ json: { messages: [], files: filtered ? visible.slice(offset, offset + Number(params.get("limit"))) : [] } });
  });
  await page.getByRole("button", { name: "搜索本会话聊天记录" }).click();
  const input = page.getByLabel("搜索本会话关键词", { exact: true });
  await page.getByRole("radio", { name: "文件", exact: true }).click();
  await input.fill("议程");
  await page.getByRole("button", { name: "加载更多文件" }).click();
  const file = page.locator("[data-search-hit]").filter({ hasText: "议程25.pdf" });
  await expect(file).toContainText("2.0 KB");
  await expect(file).toContainText("定位原消息");
  await expect(file).not.toContainText("六月计划");
  await file.scrollIntoViewIfNeeded();
  await expect(file).toBeInViewport({ ratio: 0.99 });
  const top = (await file.boundingBox())!.y;
  await file.click();
  const back = page.getByRole("button", { name: "返回搜索结果" });
  await expect(back).toBeInViewport();
  await expect(back).toContainText("议程");
  await expect(back).toBeFocused();
  const original = page.locator('[data-message-id="m17"]');
  await expect(original).toHaveAttribute("aria-current", "location");
  const focusedHeight = (await original.boundingBox())!.height;
  await expect(original).not.toHaveAttribute("aria-current", "location");
  expect((await original.boundingBox())!.height).toBeCloseTo(focusedHeight, 1);
  refreshed = true;
  await back.click();
  await expect(input).toHaveValue("议程");
  await expect(page.getByRole("radio", { name: "文件", exact: true })).toBeChecked();
  await expect(file).toBeFocused();
  await expect(file).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.locator("[data-search-hit]")).toHaveCount(36);
  await expect.poll(async () => Math.abs((await file.boundingBox())!.y - top)).toBeLessThan(2);
  await expect(page.getByRole("dialog")).toBeInViewport({ ratio: 0.99 });
  expect(await file.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await file.press("ArrowDown");
  await expect(page.locator("[data-search-hit]").filter({ hasText: "议程26.pdf" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(back).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(page.getByLabel("全局搜索关键词", { exact: true })).toHaveValue("");
});

test("leaving the workspace or starting a fresh search clears the return path", async ({ page }) => {
  const requests = await open(page);
  await search(page, "群内查找");
  await page.locator("[data-search-hit]").first().click();
  const back = page.getByRole("button", { name: "返回搜索结果" });
  await expect(back).toBeVisible();
  await page.keyboard.press("Control+2");
  await expect(page.getByRole("button", { name: "立即创建加密房间" })).toBeVisible();
  await page.keyboard.press("Control+1");
  await expect(page.locator('[data-message-id="m18"]')).toBeVisible();
  await expect(back).toHaveCount(0);
  await search(page, "第二次查找");
  await page.locator("[data-search-hit]").first().click();
  await expect(back).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByLabel("全局搜索关键词", { exact: true })).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(back).toHaveCount(0);
  expect(requests.queries).toEqual(["群内查找", "第二次查找"]);
});

test("a signed-in private room never sends search terms to Workspace and retains its composer", async ({ page }) => {
  const requests = await open(page);
  await page.keyboard.press("Control+2");
  await page.getByRole("button", { name: "立即创建加密房间" }).click();
  const composer = page.getByLabel("发送端到端加密消息", { exact: true });
  await composer.fill("本机限定检索");
  await composer.press("Enter");
  await composer.fill("直连草稿");
  await page.keyboard.press("Control+k");
  const input = page.getByRole("textbox", { name: "查找直连消息" });
  await input.fill("本机限定");
  await expect(page.locator("[data-search-hit]")).toContainText("本机限定检索");
  await expect(page.getByRole("dialog")).not.toContainText("六月计划");
  await input.press("Enter");
  await expect(composer).toHaveValue("直连草稿");
  await expect(page.locator("[data-p2p-message-id]")).toBeInViewport();
  await page.keyboard.press("Control+1");
  await search(page, "共享内容");
  await expect(page.locator("[data-search-hit]")).toContainText("共享内容");
  expect(requests.queries).toEqual(["共享内容"]);
});

test("switching lanes restores the middle of a private conversation until the reader returns to latest", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Control+2");
  await page.getByRole("button", { name: "立即创建加密房间" }).click();
  const composer = page.getByLabel("发送端到端加密消息", { exact: true });
  for (let index = 0; index < 15; index += 1) {
    await composer.fill("临时讨论 " + index + "　" + "沿着步道可以到达集合点。".repeat(5));
    await composer.press("Enter");
  }
  const list = page.getByRole("region", { name: "私密直连对话" }).locator("div.overflow-y-auto").first();
  await expect(list.locator("[data-p2p-message-id]")).toHaveCount(15);
  const top = await list.evaluate((el) => {
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
    return el.scrollTop;
  });
  expect(top).toBeGreaterThan(100);
  const latest = page.getByRole("button", { name: "回到最新消息" });
  await expect(latest).toBeVisible();
  await composer.fill("保留到回来时");
  const switchBack = async () => {
    await page.keyboard.press("Control+1");
    await expect(list).toHaveCount(0);
    await page.keyboard.press("Control+2");
    await expect(composer).toHaveValue("保留到回来时");
  };

  await switchBack();
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(top);
  await latest.click();
  await expect(latest).toBeHidden();
  await switchBack();
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
});

test("forwarding requires an explicit recipient, lets a user check and retry, and stays at the source", async ({ page }) => {
  const requests = await open(page);
  await page.getByText("会议记录 18", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "转发消息" }).click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "确认转发" });
  await expect(confirm).toBeDisabled();
  const target = dialog.getByRole("button", { name: /我的收藏/ });
  await target.click();
  const input = page.getByLabel("搜索转发目标会话");
  await input.fill("六月");
  await expect(confirm).toBeDisabled();
  await input.clear();
  await target.click();
  expect(requests.forwarded).toHaveLength(0);
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("检查目标会话");
  await expect(target).toHaveAttribute("aria-pressed", "true");
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-message-id="m18"]')).toBeVisible();
  const body = { messageIds: ["m18"], targetConversationId: "saved" };
  expect(requests.forwarded).toEqual([body, body]);
});

test("multi-select shields inline actions, keeps the draft and forwards in timeline order", async ({ page }) => {
  const requests = await open(page);
  const composer = page.getByLabel(/^发送消息到 /);
  await composer.fill("选择后还在的草稿");
  const last = page.locator('[data-message-id="m18"]');
  const first = page.locator('[data-message-id="m16"]');
  await last.getByText("会议记录 18", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "多选转发" }).click();
  await expect(composer).toBeHidden();
  const choice = first.getByRole("button", { name: /^选择消息/ });
  await choice.focus();
  await page.keyboard.press("Space");
  await expect(choice).toHaveAttribute("aria-pressed", "true");
  await expect(last.getByRole("button", { name: /^选择消息/ })).toHaveAttribute("aria-pressed", "true");
  await expect(first.locator("[inert]")).toHaveCount(1);
  const forward = page.getByRole("button", { name: "逐条转发 (2)" });
  await forward.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
  expect(requests.forwarded).toHaveLength(0);
  await forward.click();
  await dialog.getByRole("button", { name: /我的收藏/ }).click();
  const confirm = dialog.getByRole("button", { name: "确认转发" });
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("检查目标会话");
  await confirm.click();
  await expect(composer).toBeVisible();
  await expect(composer).toHaveValue("选择后还在的草稿");
  const body = { messageIds: ["m16", "m18"], targetConversationId: "saved" };
  expect(requests.forwarded).toEqual([body, body]);
  await last.getByText("会议记录 18", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "多选转发" }).click();
  await choice.click();
  await page.keyboard.press("Escape");
  await expect(composer).toBeVisible();
});

test("short viewports keep file actions visible and open the reaction picker after the menu", async ({ page }) => {
  await open(page, { file: true });
  await page.setViewportSize({ width: 320, height: 568 });
  const row = page.locator('[data-message-id="m17"]');
  const name = row.getByText("会议记录终版.pdf", { exact: true });
  await expect(name).toBeInViewport();
  await expect.poll(() => name.evaluate((el) => el.clientWidth)).toBeGreaterThan(50);
  const more = row.getByRole("button", { name: "更多消息操作" });
  for (const target of [more, page.getByRole("button", { name: "搜索本会话聊天记录" })]) {
    await expect.poll(() => target.evaluate((el) => Math.min(el.getBoundingClientRect().height, el.getBoundingClientRect().width)))
      .toBeGreaterThanOrEqual(44);
  }
  await more.click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeInViewport({ ratio: 0.99 });
  const last = menu.getByRole("menuitem").last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await menu.getByRole("menuitem", { name: "更多表情回应" }).click();
  const picker = page.getByRole("dialog", { name: "添加表情回应" });
  await expect(picker).toBeInViewport({ ratio: 0.99 });
  await picker.getByRole("button", { name: "Emoji", exact: true }).click();
  const reaction = picker.getByRole("button", { name: /^回应 / }).first();
  await expect(reaction).toBeInViewport();
  await expect.poll(() => reaction.evaluate((el) => Math.min(el.getBoundingClientRect().height, el.getBoundingClientRect().width)))
    .toBeGreaterThanOrEqual(44);
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(more).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("appearance switch has a full target and stable thumb geometry in either direction", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "设置中心" }).click();
  const control = page.getByRole("switch", { name: "减弱动态效果" });
  await expect(control).toBeVisible();
  const measure = () => control.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const track = element.querySelector(".dl-switch-track")!.getBoundingClientRect();
    const thumb = element.querySelector(".dl-switch-thumb")!.getBoundingClientRect();
    return [box.width, box.height, track.width, track.height, track.top - box.top,
      thumb.width, thumb.height, thumb.top - track.top, thumb.left - track.left].map(Math.round);
  });
  for (const dir of ["ltr", "rtl"]) {
    await page.locator("html").evaluate((element, direction) => { element.setAttribute("dir", direction); }, dir);
    if (dir === "rtl") await page.setViewportSize({ width: 320, height: 568 });
    for (const checked of [false, true]) {
      if ((await control.getAttribute("aria-checked") === "true") !== checked) {
        await control.press("Space");
      }
      await expect(control).toHaveAttribute("aria-checked", String(checked));
      const position = checked === (dir === "ltr") ? 21 : 3;
      await expect.poll(measure).toEqual([44, 44, 44, 26, 9, 20, 20, 3, position]);
    }
  }
});

test("sidebar filters and resizing are keyboard accessible and pointer resizing commits only on release", async ({ page }) => {
  await open(page);
  const handle = page.getByTestId("sidebar-resize-handle");
  const saved = () => page.evaluate(() => localStorage.getItem("dl_sidebar_width_v1"));
  await handle.press("Home");
  await expect(handle).toHaveAttribute("aria-valuenow", "240");
  const filters = page.getByRole("radiogroup", { name: "筛选对话" });
  expect(await filters.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await filters.getByRole("radio", { name: "全部" }).press("End");
  await expect(filters.getByRole("radio", { name: "@我" })).toBeChecked();
  const kind = page.getByRole("combobox", { name: "会话类型" });
  await kind.click();
  await page.getByRole("option", { name: "机器人" }).click();
  await page.getByRole("button", { name: "查看全部会话" }).click();
  await expect(filters.getByRole("radio", { name: "全部" })).toBeChecked();
  await expect(kind).toHaveText("全部类型");
  await handle.press("Enter");
  await expect.poll(saved).toBe("288");
  const rect = (await handle.boundingBox())!;
  const x = rect.x + rect.width / 2;
  await page.mouse.move(x, 320);
  await page.mouse.down();
  await page.mouse.move(x + 50, 320, { steps: 6 });
  await expect(handle).toHaveAttribute("aria-valuenow", "338");
  expect(await saved()).toBe("288");
  await page.mouse.up();
  await expect.poll(saved).toBe("338");
  await page.mouse.down();
  await page.mouse.move(x + 99, 320);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "338");
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(handle).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
