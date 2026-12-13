import { useEffect, useRef, useState } from "react";
import type { UserDeviceSummary } from "@duallane/protocol";
import { apiV1, ApiClientError } from "@/shared/lib/api-v1";
import { Button } from "@/shared/ui/Button";

export function AndroidLoginGuide() {
  return (
    <section className="space-y-4 text-sm leading-6 text-text">
      <h3 className="text-[16px] font-semibold">在 Android 上登录</h3>
      <p>打开 DualLane，确认手机和电脑连接的是同一个服务。在「共享空间」选择登录方式。</p>
      <dl className="divide-y divide-line border-y border-line">
        <div className="space-y-1 py-3">
          <dt className="font-semibold">GitHub 登录</dt>
          <dd className="text-muted">使用同一个 GitHub 账号。如果首次加入需要邀请码，请在登录前填写。</dd>
        </div>
        <div className="space-y-1 py-3">
          <dt className="font-semibold">邮箱验证码</dt>
          <dd className="text-muted">已加入空间的成员可用绑定邮箱登录。若未绑定，请使用 GitHub 已验证的主邮箱。</dd>
        </div>
      </dl>
      <p className="text-[13px] text-muted">私密直连无需登录。</p>
    </section>
  );
}

export function DeviceSettings({ preview }: { preview: boolean }) {
  return (
    <section className="space-y-2">
      <h3 className="text-[16px] font-semibold text-text">设备登记</h3>
      {preview ? (
        <p className="text-sm text-muted">预览模式不读取或修改设备登记。</p>
      ) : <DeviceRegistrations />}
    </section>
  );
}

type Device = Pick<UserDeviceSummary, "id" | "platform" | "deviceName" | "lastActiveAt" | "current"> & {
  appVersion?: string;
  revokedAt?: string | null;
};

type Removal = { id: string; phase: "confirm" | "pending" | "failed" };

function describeDevice(device: Device) {
  const name = device.deviceName.trim() || "未命名设备";
  const platform = device.platform === "android" ? "Android"
    : device.platform === "ios" ? "iOS"
    : device.platform === "web" ? "网页端" : "其他设备";
  const activity = Date.parse(device.lastActiveAt);
  const lastSeen = Number.isFinite(activity)
    ? "最近活跃 " + new Date(activity).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false })
    : "暂无活跃时间";
  return { name, version: device.appVersion ? platform + " v" + device.appVersion : platform, lastSeen };
}

function DeviceRegistrations() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      try {
        const result = await apiV1.listDevices();
        if (!active) return;
        const list: Device[] = result.devices;
        // Reject ambiguous rows before binding a destructive action to an identifier.
        if (!Array.isArray(list) || list.some((entry) =>
          !entry || typeof entry.id !== "string" || !entry.id.trim() || typeof entry.deviceName !== "string"
        ) || new Set(list.map((entry) => entry.id)).size !== list.length) {
          throw new Error("Invalid device list");
        }
        setDevices(list.filter((device) => !device.revokedAt));
      } catch {
        if (active) setFailed(true);
      }
    });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (removal?.phase === "confirm") cancel.current?.focus();
    if (!removal && !notice) trigger.current?.focus();
    if (removal?.phase === "failed" || notice) feedback.current?.focus();
  }, [removal, notice]);

  async function remove(device: Device) {
    if (removal?.id !== device.id || removal.phase === "pending" || device.current !== false) return;
    setRemoval({ id: device.id, phase: "pending" });
    try {
      const result = await apiV1.revokeDevice(device.id);
      if (result.revoked !== true) throw new Error("Unconfirmed device removal");
      setNotice("已移除设备登记。");
    } catch (error) {
      if (!(error instanceof ApiClientError && error.status === 404 && error.code === "v1.not_found")) {
        setRemoval({ id: device.id, phase: "failed" });
        return;
      }
      setNotice("这条登记已不存在。");
    }
    setDevices((current) => current?.filter((entry) => entry.id !== device.id) ?? null);
    setRemoval(null);
  }

  const pending = removal?.phase === "pending";
  return (
    <div className="min-w-0">
      <p className="text-[13px] leading-5 text-muted">
        这里只列出已登记的设备。移除登记不会让该设备退出登录。
      </p>
      {notice && <p tabIndex={-1} ref={feedback} role="status" className="mt-3 text-sm text-text">{notice}</p>}
      {failed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 py-4">
          <p className="text-sm text-danger" role="alert">设备登记加载失败。</p>
          <Button
            type="button"
            variant="secondary" size="sm" className="max-compact:min-h-11"
            onClick={() => { setFailed(false); setAttempt((value) => value + 1); }}
          >
            重新加载
          </Button>
        </div>
      ) : !devices || !devices.length ? (
        <p role="status" className="py-8 text-center text-sm text-muted">
          {devices ? "暂无已登记的设备" : "正在加载设备登记…"}
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-line">
          {devices.map((device) => {
            const { name, version, lastSeen } = describeDevice(device);
            const confirming = removal?.id === device.id;
            return (
              <li className="py-3" key={device.id}>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                    <p className="text-sm font-semibold text-text">{name}</p>
                    <p className="text-xs leading-5 text-muted">{version} · {lastSeen}</p>
                  </div>
                  {device.current ? (
                    <span className="shrink-0 text-[13px] font-medium text-accent">本机</span>
                  ) : device.current === false ? (
                    <div hidden={confirming} className="shrink-0">
                      <Button
                        type="button"
                        variant="ghost" size="sm" className="shrink-0 text-danger hover:bg-danger-soft max-compact:min-h-11"
                        disabled={Boolean(removal)}
                        aria-label={"移除「" + name + "」的登记"}
                        onClick={(event) => {
                          trigger.current = event.currentTarget;
                          setNotice("");
                          setRemoval({ id: device.id, phase: "confirm" });
                        }}
                      >
                        移除登记
                      </Button>
                    </div>
                  ) : null}
                </div>
                {confirming && (
                  <div role="group" aria-label="确认移除设备登记" className="mt-3 space-y-2 rounded-xl bg-soft p-3">
                    <p className="text-sm text-text [overflow-wrap:anywhere]">确定移除「{name}」的登记吗？</p>
                    {removal.phase === "failed" && (
                      <p role="alert" ref={feedback} tabIndex={-1} className="text-[13px] text-danger">未能移除登记，请重试。</p>
                    )}
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        ref={cancel}
                        type="button"
                        variant="secondary" size="sm" className="max-compact:min-h-11"
                        disabled={pending}
                        onClick={() => setRemoval(null)}
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        variant="danger" size="sm" className="max-compact:min-h-11"
                        disabled={pending}
                        aria-busy={pending}
                        onClick={() => void remove(device)}
                      >
                        {pending ? "正在移除…" : "确认移除"}
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
