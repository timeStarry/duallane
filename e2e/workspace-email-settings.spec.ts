import { expect, test, type Page, type Route } from "@playwright/test";

const sendURL = "/api/v1/account/email/send-code";
const verifyURL = "/api/v1/account/email/verify";
const notificationsURL = "/api/workspace/me/notifications";
const initialSettings = {
  enabled: true, immediateEnabled: true, digestEnabled: false,
  email: "alerts@example.test", maskedEmail: "a***s@example.test", emailVerified: true, mailAvailable: true,
};

function challenge(id: string) {
  return { challengeId: id, maskedEmail: id + "***@example.test", resendAfterSeconds: 23,
    expiresAt: new Date(Date.now() + 600_000).toISOString() };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

const send = (page: Page) => page.getByRole("button", { name: "获取验证码", exact: true });
const address = (page: Page) => page.getByLabel("绑定登录邮箱", { exact: true });
const code = (page: Page) => page.getByLabel("邮箱绑定验证码", { exact: true });
const confirm = (page: Page) => page.getByRole("button", { name: "确认绑定", exact: true });
const fail = (route: Route) => route.fulfill({ status: 503, json: { error: { code: "test.unavailable" } } });

async function profile(page: Page) {
  await page.getByRole("button", { name: "设置中心", exact: true }).click();
  await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "个人", exact: true }).click();
  await expect(page.getByText("登录邮箱", { exact: true })).toBeVisible();
}

// All addresses and codes are synthetic. No email or account backend is contacted.
async function open(page: Page, boundEmail = "") {
  const session = { id: "A", boundEmail, expire: () => {} };
  await page.routeWebSocket("**/ws/workspace", (socket) => {
    socket.onMessage(() => {});
    session.expire = () => socket.send(JSON.stringify({ version: 1, type: "error", error: { code: "auth.required" } }));
  });
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path.endsWith("/bootstrap")) return json({
      auth: { currentUser: { id: session.id, displayName: "成员" + session.id, role: "member" }, boundEmail: session.boundEmail },
      preferences: {}, conversations: [{ id: "saved", type: "saved", memberIds: [session.id] }],
    });
    if (path.endsWith("/messages")) return json({ messages: [] });
    if (path === notificationsURL) return json({ notifications: initialSettings });
    if (path === sendURL) return json(challenge("a"));
    return json({ ok: true });
  });
  await page.goto("/workspace");
  await expect(page.getByRole("button", { name: "个人菜单" })).toBeVisible();
  return session;
}

test("changing addresses invalidates both an issued code and a late send, including the resend timer", async ({ page }) => {
  await open(page);
  const started = deferred(), release = deferred();
  const submissions: unknown[] = [];
  await page.route("**" + sendURL, async (route) => {
    const { email } = route.request().postDataJSON();
    if (email === "a@example.test") {
      started.resolve();
      await release.promise;
    }
    await route.fulfill({ json: challenge(email[0]) });
  });
  await page.route("**" + verifyURL, async (route) => {
    submissions.push(route.request().postDataJSON());
    await route.fulfill({ json: { boundEmail: "c@example.test", maskedEmail: "c***@example.test" } });
  });
  await profile(page);
  await address(page).fill("a@example.test");
  await send(page).click();
  await started.promise;
  await address(page).fill("b@example.test");
  await expect(send(page)).toBeEnabled();
  await send(page).click();
  await expect(code(page)).toBeVisible();
  const late = page.waitForResponse((r) => r.url().endsWith(sendURL));
  release.resolve();
  await late;
  await expect(page.getByText(/验证码已发送至 b\*\*\*@example\.test/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^(?:[1-9]|1\d|2[0-3]) 秒后重发$/ })).toBeDisabled();
  await code(page).fill("123456");
  await address(page).fill("C@example.test");
  await expect(code(page)).toHaveCount(0);
  await expect(send(page)).toBeEnabled();
  await send(page).click();
  await expect(code(page)).toHaveValue("");
  await code(page).fill("654321");
  await confirm(page).click();
  await expect(page.getByText("c@example.test", { exact: true })).toBeVisible();
  expect(submissions).toEqual([{ challengeId: "C", code: "654321" }]);
});

test("cancel, close, and reopen never reuse a prior challenge or report its late feedback", async ({ page }) => {
  await open(page, "member@example.test");
  const started = deferred(), release = deferred();
  await page.route("**" + sendURL, async (route) => {
    started.resolve();
    await release.promise;
    await route.fulfill({ json: challenge("old") });
  });
  await profile(page);
  const replace = page.getByRole("button", { name: "更换", exact: true });
  await replace.click();
  await address(page).fill("old@example.test");
  await send(page).click();
  await started.promise;
  await page.getByRole("button", { name: "取消更换" }).click();
  await replace.click();
  const late = page.waitForResponse((r) => r.url().endsWith(sendURL));
  release.resolve();
  await late;
  await address(page).fill("another@example.test");
  await expect(send(page)).toBeEnabled();
  await expect(code(page)).toHaveCount(0);
  await expect(page.getByText(/old\*\*\*@example\.test/)).toHaveCount(0);
  await send(page).click();
  await expect(code(page)).toBeFocused();
  await code(page).fill("654321");
  await page.keyboard.press("Escape");
  await profile(page);
  await replace.click();
  await expect(address(page)).toHaveValue("");
  await expect(code(page)).toHaveCount(0);
  await expect(page.getByText(/old\*\*\*@example\.test/)).toHaveCount(0);
});

test("a failed preference read never looks disabled and only one changed field is retried after an unconfirmed save", async ({ page }) => {
  await open(page);
  let reads = 0;
  const writes: unknown[] = [];
  await page.route("**" + notificationsURL, async (route) => {
    if (route.request().method() === "GET") {
      if (++reads === 1) return fail(route);
      return route.fulfill({ json: { notifications: initialSettings } });
    }
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) return route.fulfill({ json: { ok: true } });
    if (writes.length === 2) return fail(route);
    return route.fulfill({ json: { notifications: { ...initialSettings, immediateEnabled: false, digestEnabled: true } } });
  });
  await profile(page);
  await page.setViewportSize({ width: 320, height: 620 });
  const section = page.getByRole("region", { name: "离线邮件提醒" });
  const retry = section.getByRole("button", { name: "重新加载" });
  await expect(retry).toBeVisible();
  await expect(section.getByRole("switch")).toHaveCount(0);
  await retry.click();
  const switches = section.getByRole("switch");
  await expect(switches).toHaveCount(3);
  await expect(section).toContainText("a***s@example.test");
  await expect(section).not.toContainText("alerts@example.test");
  await expect(switches.nth(1)).toBeChecked();
  await switches.nth(1).click();
  for (let i = 0; i < 2; i++) {
    await expect(section.getByRole("alert")).toContainText("未能保存");
    await expect(switches.nth(1)).toBeChecked();
    await section.getByRole("button", { name: "重试保存" }).click();
  }
  await expect(switches.nth(1)).not.toBeChecked();
  await expect(switches.nth(2)).toBeChecked();
  await expect(section).toContainText("已保存");
  expect(writes).toEqual(Array(3).fill({ immediateEnabled: false }));
  expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect((await switches.first().boundingBox())!.width).toBeGreaterThanOrEqual(44);
  expect((await switches.first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

test("a missing mail service and unverified recipient are visible regardless of login email", async ({ page }) => {
  await open(page, "login@example.test");
  await page.route("**" + notificationsURL, (route) => route.fulfill({ json: { notifications: {
    ...initialSettings, emailVerified: false, mailAvailable: false,
  } } }));
  await profile(page);
  const section = page.getByRole("region", { name: "离线邮件提醒" });
  await expect(section).toContainText("邮件服务暂不可用");
  await expect(section).toContainText("未验证");
  await expect(section).toContainText("a***s@example.test");
  await expect(section).not.toContainText("login@example.test");
  await expect(section.getByRole("switch").first()).toBeChecked();
  await expect(section.getByRole("switch").first()).toBeEnabled();
});

for (const method of ["verify", "unbind"] as const) {
  test(`a late ${method} acknowledgement cannot change the next signed-in member`, async ({ page }) => {
    const session = await open(page, method === "verify" ? "" : "first@example.test");
    const started = deferred(), release = deferred();
    const endpoint = method === "verify" ? verifyURL : "/api/v1/account/email";
    await page.route("**" + endpoint, async (route) => {
      expect(await route.request().headerValue("X-DualLane-Expected-User")).toBe("A");
      started.resolve();
      await release.promise;
      return route.fulfill({ json: method === "verify" ? { bound: true, email: "first@example.test" } : { ok: true } });
    });
    await profile(page);
    if (method === "verify") {
      await address(page).fill("first@example.test");
      await send(page).click();
      await code(page).fill("654321");
      await confirm(page).click();
      await expect(address(page)).not.toBeEditable();
    } else {
      await page.getByRole("button", { name: "解绑", exact: true }).click();
      await page.getByRole("button", { name: "确认解绑" }).click();
    }
    await started.promise;
    session.id = "B";
    session.boundEmail = "second@example.test";
    session.expire();
    await page.getByRole("button", { name: "重新确认账号" }).click();
    await profile(page);
    const late = page.waitForResponse((r) => r.url().endsWith(endpoint));
    release.resolve();
    await late;
    await expect(page.getByText(session.boundEmail, { exact: true })).toBeVisible();
    await expect(page.getByText("first@example.test", { exact: true })).toHaveCount(0);
    await expect(code(page)).toHaveCount(0);
  });
}

test("the email controls fit a narrow screen and a legacy binding response refreshes the delivery address", async ({ page }) => {
  await open(page);
  let saved = false;
  await page.route("**" + verifyURL, async (route) => {
    saved = true;
    return route.fulfill({ json: { bound: true, email: "canonical@example.test" } });
  });
  await page.route("**" + notificationsURL, (route) => route.fulfill({ json: { notifications: saved
    ? { enabled: true, immediateEnabled: false, digestEnabled: false, email: "legacy@example.test", verified: true }
    : initialSettings } }));
  await profile(page);
  await page.setViewportSize({ width: 320, height: 620 });
  await address(page).fill("Canonical@example.test");
  await send(page).click();
  await expect(code(page)).toBeFocused();
  await code(page).fill("654321");
  const region = page.getByRole("region", { name: "登录邮箱" });
  expect(await region.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const field of [address(page), code(page), confirm(page)]) {
    expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await code(page).press("Enter");
  await expect(region).toContainText("canonical@example.test");
  const reminders = page.getByRole("region", { name: "离线邮件提醒" });
  await expect(reminders).toContainText("legacy@example.test");
  await expect(reminders).toContainText("未选择提醒方式");
  await expect(reminders).not.toContainText("a***s@example.test");
});

test("pasting a spaced code, retrying after a rejected verify, and reopening during submission keep one operation", async ({ page }) => {
  await open(page);
  const started = deferred(), release = deferred();
  let verifies = 0;
  await page.route("**" + verifyURL, async (route) => {
    expect(route.request().postDataJSON()).toEqual({ challengeId: "a", code: "123456" });
    if (++verifies === 1) return fail(route);
    started.resolve();
    await release.promise;
    await route.fulfill({ json: { boundEmail: "one@example.test" } });
  });
  await profile(page);
  await address(page).fill("one@example.test");
  await address(page).press("Enter");
  await expect(code(page)).toBeFocused();
  await page.keyboard.insertText("123 456");
  await expect(code(page)).toHaveValue("123456");
  await confirm(page).click();
  const binding = page.getByRole("region", { name: "登录邮箱" });
  await expect(binding.getByRole("alert")).toHaveText("未能确认绑定结果，请重试");
  await expect(address(page)).toHaveValue("one@example.test");
  await expect(code(page)).toHaveValue("123456");
  await confirm(page).click();
  await started.promise;
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "设置中心", exact: true }).click();
  await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "个人", exact: true }).click();
  await expect(page.getByText("正在确认上次修改…")).toBeVisible();
  await expect(send(page)).toHaveCount(0);
  release.resolve();
  await expect(binding).toContainText("one@example.test");
  expect(verifies).toBe(2);
});

test("preview binding and unbinding require explicit steps and never submit email or reminder requests", async ({ page }) => {
  const calls: string[] = [];
  await page.routeWebSocket("**/ws/**", (socket) => { socket.onMessage(() => {}); });
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("/account/email") || path === notificationsURL) calls.push(path);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/workspace?preview=1");
  await profile(page);
  await expect(page.getByText(/预览模式不会发送邮件/)).toBeVisible();
  await address(page).fill("preview@example.test");
  await send(page).click();
  await code(page).fill("654321");
  await confirm(page).click();
  await expect(page.getByText("preview@example.test", { exact: true })).toBeVisible();
  const unbind = page.getByRole("button", { name: "解绑", exact: true });
  await unbind.click();
  const cancel = page.getByRole("region", { name: "登录邮箱" }).getByRole("button", { name: "取消", exact: true });
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(unbind).toBeFocused();
  await unbind.click();
  await page.getByRole("button", { name: "确认解绑" }).click();
  await expect(address(page)).toHaveValue("");
  await page.getByRole("switch", { name: "即时提醒", exact: true }).click();
  await expect(page.getByRole("switch", { name: "即时提醒", exact: true })).not.toBeChecked();
  expect(calls).toEqual([]);
});

test("network and server failures offer a retry while a rejected code can be replaced directly", async ({ page }) => {
  await open(page);
  let sends = 0;
  await page.route("**" + sendURL, (route) => {
    if (++sends === 1) return route.abort("internetdisconnected");
    if (sends === 2) return fail(route);
    return route.fulfill({ json: challenge("a") });
  });
  const reason = "验证码错误或已失效，请重新获取";
  await page.route("**" + verifyURL, (route) => route.fulfill({
    status: 400, json: { error: { code: "v1.challenge_invalid", message: reason } },
  }));
  await profile(page);
  const alert = page.getByRole("region", { name: "登录邮箱" }).getByRole("alert");
  await address(page).fill("a@example.test");
  await send(page).click();
  await expect(alert).toHaveText("网络连接失败，请检查网络后重试");
  await send(page).click();
  await expect(alert).toHaveText("未能发送验证码，请稍后重试");
  await send(page).click();
  await code(page).fill("654321");
  await confirm(page).click();
  await expect(alert).toHaveText(reason);
  await expect(code(page)).toBeFocused();
  await page.keyboard.insertText("123456");
  await expect(code(page)).toHaveValue("123456");
  await expect(alert).toHaveCount(0);
});

test("a delayed login code stays with its address and a wrong code can be replaced in one keystroke", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const started = deferred(), release = deferred();
  const loginSend = "/api/v1/auth/email/send-code";
  const attempts: unknown[] = [];
  await page.route("**" + loginSend, async (route) => {
    const { email } = route.request().postDataJSON();
    if (email === "a@example.test") {
      started.resolve();
      await release.promise;
    }
    await route.fulfill({ json: challenge(email[0]) });
  });
  await page.route("**/api/v1/auth/email/verify", async (route) => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length > 1) return route.fulfill({ json: { ok: false, user: { id: "stale" } } });
    await route.fulfill({ status: 400, json: { error: { code: "v1.challenge_invalid", message: "验证码错误或已失效" } } });
  });
  await page.goto("/workspace");
  await page.getByRole("radio", { name: "邮箱验证码", exact: true }).click();
  const email = page.getByLabel("登录邮箱", { exact: true });
  const digits = page.getByLabel("登录验证码", { exact: true });
  const verify = page.getByRole("button", { name: "验证并进入共享空间" });
  await email.fill("a@example.test");
  await send(page).click();
  await started.promise;
  await email.fill("b@example.test");
  const late = page.waitForResponse((r) => r.url().endsWith(loginSend));
  await expect(send(page)).toBeEnabled();
  await email.press("Enter");
  await late;
  await expect(digits).toBeFocused();
  const previous = page.waitForResponse((r) => r.url().endsWith(loginSend));
  release.resolve();
  await previous;
  await expect(page.getByText(/b\*\*\*@example\.test/)).toBeVisible();
  await expect(page.getByText(/a\*\*\*@example\.test/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(?:[1-9]|1\d|2[0-3]) 秒后重发$/ })).toBeDisabled();
  await page.keyboard.insertText("321 654");
  await verify.click();
  await expect(page.getByRole("alert").filter({ hasText: "验证码错误或已失效" })).toBeVisible();
  await expect(digits).toBeFocused();
  await page.keyboard.insertText("8");
  await expect(digits).toHaveValue("8");
  expect(attempts).toEqual([{ email: "b@example.test", challengeId: "b", code: "321654", client: "web" }]);
  await digits.fill("654321");
  await verify.click();
  await expect(page.getByRole("alert").filter({ hasText: "未能确认登录" })).toBeVisible();
  await expect(digits).toHaveValue("654321");
  await email.fill("a@example.test");
  await email.fill("b@example.test");
  await expect(digits).toHaveValue("");
  await expect(verify).toBeDisabled();
  await expect(send(page)).toBeEnabled();
  await expect(page.getByText(/b\*\*\*@example\.test/)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
