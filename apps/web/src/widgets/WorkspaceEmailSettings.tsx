import { useEffect, useRef, useState } from "react";
import { Bell, Mail } from "lucide-react";
import { useWorkspaceStore } from "@/entities/workspace/store";
import { ApiClientError, apiV1, type BoundEmailStatusDTO, type OfflineEmailNotificationsDTO as Preferences } from "@/shared/lib/api-v1";
import { emailError, useEmailChallenge } from "@/shared/lib/use-email-challenge";
import { Button, Input, Switch } from "@/shared/ui";

type Action = "verify" | "unbind" | "notifications";
type Saving = { busy?: Action; save: (action: Action, commit: () => Promise<void>) => void };

// A submitted write survives closing the dialog. On re-entry wait for its
// acknowledgement before loading preferences or offering a competing write.
let pending: { epoch: number; done: Promise<void> } | undefined;

export function WorkspaceEmailSettings({ epoch, preview }: { epoch: number; preview: boolean }) {
  const boundEmail = useWorkspaceStore((state) => state.boundEmail);
  const [busy, setBusy] = useState<Action>();
  const [prior, setPrior] = useState(() => pending?.epoch === epoch ? pending.done : undefined);

  useEffect(() => {
    if (prior) void prior.then(() => setPrior(undefined));
  }, [prior]);

  if (prior) return <p role="status" className="text-sm text-muted">正在确认上次修改…</p>;

  function save(action: Action, commit: () => Promise<void>) {
    if (pending?.epoch === epoch || useWorkspaceStore.getState().sessionEpoch !== epoch) return;
    setBusy(action);
    const done = commit().finally(() => {
      if (pending?.done === done) pending = undefined;
      setBusy(undefined);
    });
    pending = { epoch, done };
  }

  return (
    <div className="min-w-0 divide-y divide-line rounded-2xl border border-line px-4 [overflow-wrap:anywhere]">
      <LoginEmail busy={busy} save={save} preview={preview} boundEmail={boundEmail} />
      <EmailReminders key={preview ? "preview" : boundEmail} busy={busy} save={save} preview={preview} />
    </div>
  );
}

const compact = "shrink-0 max-compact:min-h-11";

function LoginEmail({ busy, save, preview, boundEmail }: Saving & { preview: boolean; boundEmail: string }) {
  const [mode, setMode] = useState<"view" | "change" | "remove">("view");
  const cancel = useRef<HTMLButtonElement>(null);
  const changeButton = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const locked = busy === "verify" || busy === "unbind";
  const {
    address, challenge, digits, setDigits, sending, cooldown, error, setError, notice, setNotice,
    emailField, codeField, focusCode, reset, requestCode,
  } = useEmailChallenge(preview
    ? async () => ({ challengeId: "preview", maskedEmail: "", resendAfterSeconds: 60 })
    : apiV1.sendBindEmailCode, locked);

  useEffect(() => {
    if (mode === "change") emailField.current?.focus();
    if (mode === "remove") cancel.current?.focus();
  }, [mode, emailField]);

  function cancelAction() {
    const trigger = mode === "change" ? changeButton : removeButton;
    reset("");
    setMode("view");
    window.requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }

  function commit(action: "verify" | "unbind") {
    if (busy || sending) return;
    if (action === "verify" && (!challenge || challenge.email !== address.trim() || digits.length !== 6)) return;
    if (action === "verify") codeField.current?.focus({ preventScroll: true });
    const { sessionEpoch, currentUser } = useWorkspaceStore.getState();
    save(action, async () => {
      setError("");
      setNotice("");
      try {
        let next = "";
        if (action === "unbind") {
          if (!preview && (await apiV1.unbindAccountEmail()).ok !== true) {
            return setError("未能确认解绑结果，请重试");
          }
        } else {
          if (!challenge) return;
          const result: BoundEmailStatusDTO = preview
            ? { boundEmail: challenge.email }
            : await apiV1.verifyBindEmail(challenge.id, digits);
          next = result.boundEmail?.trim() || result.email?.trim() || (result.bound === true ? challenge.email : "");
          if (!next || result.bound === false) return setError("未能确认绑定结果，请重试");
        }
        const current = useWorkspaceStore.getState();
        if (current.sessionEpoch !== sessionEpoch || current.currentUser?.id !== currentUser?.id) return;
        if (current.boundEmail !== boundEmail && current.boundEmail !== next) {
          setError("登录邮箱已变化，请核对后重试");
          return;
        }
        current.setBoundEmailLocal(next);
        reset("");
        setMode("view");
        setNotice(preview ? "预览模式，未修改账号" : next ? "登录邮箱已绑定" : "登录邮箱已解绑");
      } catch (failure) {
        setError(emailError(failure, action === "verify" ? "未能确认绑定结果，请重试" : "未能确认解绑结果，请重试"));
        if (failure instanceof ApiClientError && failure.code === "v1.challenge_invalid") focusCode(true);
      }
    });
  }

  return (
    <section aria-label="登录邮箱" className="min-w-0 space-y-3 py-4">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-text">
        <Mail aria-hidden="true" className="size-4 text-shared" />登录邮箱
      </h3>
      {boundEmail && mode !== "change" ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 text-sm text-text">{boundEmail}</span>
            {mode === "view" && (
              <div className="flex gap-1">
                <Button ref={changeButton} size="sm" className={compact} disabled={!!busy}
                  onClick={() => { reset(""); setMode("change"); }}>更换</Button>
                <Button ref={removeButton} size="sm" className={compact} variant="ghost" disabled={!!busy}
                  onClick={() => { reset(""); setMode("remove"); }}>解绑</Button>
              </div>
            )}
          </div>
          {mode === "remove" && (
            <div className="space-y-2">
              <p className="text-[13px] leading-5 text-muted">
                解除登录绑定后，请核对下方的离线邮件收件地址。
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button ref={cancel} size="sm" className={compact} disabled={locked}
                  onClick={cancelAction}>取消</Button>
                <Button variant="danger" className={compact} size="sm" disabled={!!busy}
                  busy={busy === "unbind"} onClick={() => commit("unbind")}>确认解绑</Button>
              </div>
            </div>
          )}
        </>
      ) : (
        <form className="space-y-2.5" noValidate onSubmit={(event) => {
          event.preventDefault();
          if (challenge) commit("verify");
          else void requestCode();
        }}>
          <p className="text-[13px] leading-5 text-muted">
            {preview ? "预览模式不会发送邮件，可输入任意 6 位数字体验绑定。" :
              "优先使用绑定地址登录。未绑定时可使用 GitHub 已验证的主邮箱。"}
          </p>
          <div className="flex gap-2 max-narrow:flex-col">
            <Input ref={emailField} type="email" value={address} autoComplete="email" enterKeyHint="next" required
              readOnly={locked} onChange={(event) => reset(event.target.value)}
              placeholder="name@example.com" aria-label="绑定登录邮箱"
              className="min-w-0 flex-1 max-compact:min-h-11" />
            <Button size="md" type={challenge ? "button" : "submit"} className={compact}
              busy={sending} disabled={locked || cooldown > 0 || !address.trim()}
              onClick={challenge ? () => void requestCode() : undefined}>
              {cooldown > 0 ? `${cooldown} 秒后重发` : "获取验证码"}
            </Button>
          </div>
          {challenge && (
            <>
              {!preview && <p role="status" className="text-[13px] leading-5 text-muted">
                {challenge.masked ? `验证码已发送至 ${challenge.masked}` : "验证码已发送"}
              </p>}
              <div className="flex gap-2 max-narrow:flex-col">
                <Input ref={codeField} value={digits} inputMode="numeric" enterKeyHint="done"
                  readOnly={locked || sending} autoComplete="one-time-code" aria-label="邮箱绑定验证码"
                  placeholder="6 位数字验证码" className="min-w-0 flex-1 font-mono tabular-nums max-compact:min-h-11"
                  onChange={(event) => { setDigits(event.target.value.replace(/\D/g, "").slice(0, 6)); setError(""); }} />
                <Button type="submit" variant="primary" className={compact} busy={busy === "verify"}
                  disabled={!!busy || sending || digits.length !== 6}>确认绑定</Button>
              </div>
            </>
          )}
          {mode === "change" && (
            <div className="flex justify-end">
              <Button size="sm" variant="ghost" className={compact} disabled={locked}
                onClick={cancelAction}>取消更换</Button>
            </div>
          )}
        </form>
      )}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      {notice && <p role="status" className="text-[13px] text-muted">{notice}</p>}
    </section>
  );
}

type PreferenceKey = "enabled" | "immediateEnabled" | "digestEnabled";
type Change = { key: PreferenceKey; value: boolean };

const controls: { key: PreferenceKey; label: string; detail: string }[] = [
  { key: "enabled", label: "接收离线邮件", detail: "按会话的提醒设置接收邮件" },
  { key: "immediateEnabled", label: "即时提醒", detail: "离线时尽快提醒仍未读的消息" },
  { key: "digestEnabled", label: "未读摘要", detail: "按周期合并未读消息，在线时也可能收到" },
];

function confirmed(value: Preferences | undefined): value is Preferences {
  return !!value && controls.every(({ key }) => typeof value[key] === "boolean");
}

function EmailReminders({ busy, save, preview }: Saving & { preview: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [preferences, setPreferences] = useState<Preferences | null>(() => preview
    ? { enabled: true, immediateEnabled: true, digestEnabled: false }
    : null);
  const [readFailed, setReadFailed] = useState(false);
  const [retry, setRetry] = useState<Change>();
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (preview) return;
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      try {
        const { notifications } = await apiV1.getMyNotifications();
        if (!active) return;
        if (confirmed(notifications)) setPreferences(notifications);
        else setReadFailed(true);
      } catch {
        if (active) setReadFailed(true);
      }
    });
    return () => { active = false; };
  }, [preview, attempt]);

  function update(change: Change) {
    if (!preferences || busy) return;
    const { key, value } = change;
    save("notifications", async () => {
      setRetry(undefined);
      setSaved(false);
      try {
        const next = preview ? { ...preferences, [key]: value }
          : (await apiV1.updateMyNotifications({ [key]: value })).notifications;
        if (!confirmed(next) || next[key] !== value) {
          setRetry(change);
          return;
        }
        setPreferences(next);
        setSaved(true);
      } catch {
        setRetry(change);
      }
    });
  }

  const address = preferences?.maskedEmail || preferences?.email;
  const verified = preferences?.emailVerified ?? preferences?.verified;
  return (
    <section aria-label="离线邮件提醒" className="min-w-0 space-y-3 py-4">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-text">
        <Bell aria-hidden="true" className="size-4 text-shared" />离线邮件提醒
      </h3>
      {readFailed ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-[13px] text-danger">未能读取邮件设置</p>
          <Button className={compact} size="sm" onClick={() => {
            setReadFailed(false);
            setAttempt((n) => n + 1);
          }}>重新加载</Button>
        </div>
      ) : !preferences ? (
        <p role="status" className="text-[13px] text-muted">正在读取邮件设置…</p>
      ) : (
        <>
          <div className="space-y-1 text-[13px] leading-5 text-muted">
            {preview ? <p>预览模式，修改仅在本页生效。</p> : address ? (
              <p>收件邮箱 <span className="font-medium text-text">{address}</span>
                {verified === false && <span className="ml-1 text-danger">未验证，暂时无法收信</span>}
              </p>
            ) : preferences.email === null || verified === false ? (
              <p>尚未设置已验证的收件邮箱</p>
            ) : null}
            {preferences.mailAvailable === false && <p>邮件服务暂不可用，偏好仍可修改。</p>}
            {preferences.enabled && !preferences.immediateEnabled && !preferences.digestEnabled && (
              <p>未选择提醒方式，暂时不会发送邮件。</p>
            )}
          </div>
          <div className="space-y-2.5">
            {controls.map(({ key, label, detail }) => (
              <div key={key} className="flex min-w-0 items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-text">{label}</div>
                  <div className="mt-0.5 text-xs leading-5 text-muted">{detail}</div>
                </div>
                <Switch label={label} disabled={!!busy || (key !== "enabled" && !preferences.enabled)}
                  checked={preferences[key]} onCheckedChange={(value) => update({ key, value })} />
              </div>
            ))}
          </div>
          {retry ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="alert" className="text-[13px] text-danger">未能保存，仍显示上次确认的设置</p>
              <Button size="sm" className={compact} disabled={!!busy} onClick={() => update(retry)}>重试保存</Button>
            </div>
          ) : !preview && (busy === "notifications" || saved) && (
            <p role="status" className="text-xs text-muted">{busy === "notifications" ? "正在保存…" : "提醒偏好已保存"}</p>
          )}
        </>
      )}
    </section>
  );
}
