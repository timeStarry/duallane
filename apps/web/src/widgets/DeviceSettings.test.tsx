import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AndroidLoginGuide, DeviceSettings } from "./DeviceSettings";

describe("Workspace phone access settings", () => {
  it("only explains supported Android login methods and keeps credentials out of the page", () => {
    const html = renderToStaticMarkup(<AndroidLoginGuide />);
    expect(html).toContain("GitHub 登录");
    expect(html).toContain("邮箱验证码");
    expect(html).toContain("私密直连无需登录");
    expect(html).not.toMatch(/扫码|qr-login|challenge|授权此|iOS/);
  });

  it("preview has neither synthetic registrations nor destructive controls", () => {
    const html = renderToStaticMarkup(<DeviceSettings preview />);
    expect(html).toContain("预览模式不读取或修改设备登记");
    expect(html).not.toMatch(/<button|iPhone|MacBook|正在加载/);
  });

  it("starts in a loading state without claiming that the device is alone or remotely signed out", () => {
    const html = renderToStaticMarkup(<DeviceSettings preview={false} />);
    expect(html).toContain("正在加载设备登记");
    expect(html).toContain("移除登记不会让该设备退出登录");
    expect(html).not.toMatch(/暂无已登记|仅本机在线|活跃设备与会话|下线/);
  });
});
