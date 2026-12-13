import { ArrowRight } from "lucide-react";
import { ApiClientError, apiV1 } from "@/shared/lib/api-v1";
import { emailError, useEmailChallenge } from "@/shared/lib/use-email-challenge";
import { Button, Input } from "@/shared/ui";

type Props = {
  verifying: boolean;
  setVerifying: (value: boolean) => void;
  onVerified: () => Promise<void>;
};

export function WorkspaceEmailLogin({ verifying, setVerifying, onVerified }: Props) {
  const {
    address, challenge, digits, setDigits, sending, cooldown, error, setError,
    emailField, codeField, focusCode, reset, requestCode,
  } = useEmailChallenge(apiV1.sendLoginEmailCode, verifying);
  const ready = challenge && challenge.email === address.trim() && digits.length === 6;

  async function verify() {
    if (!ready || verifying || sending) return;
    codeField.current?.focus({ preventScroll: true });
    setError("");
    setVerifying(true);
    try {
      const result = await apiV1.verifyLoginEmail(challenge.email, challenge.id, digits);
      const member = typeof result.user?.id === "string" && result.user.id.trim();
      if (result.ok === false || (result.ok !== true && !member)) return setError("未能确认登录，请重试");
      reset("");
      await onVerified();
    } catch (failure) {
      setError(emailError(failure, "验证码登录失败，请重试"));
      if (failure instanceof ApiClientError && failure.code === "v1.challenge_invalid") focusCode(true);
    } finally {
      setVerifying(false);
    }
  }

  return (
    <form noValidate className="min-w-0 space-y-2.5" onSubmit={(event) => {
      event.preventDefault();
      if (challenge) void verify();
      else void requestCode();
    }}>
      <div className="flex min-w-0 gap-2">
        <Input ref={emailField} type="email" value={address} required autoComplete="email" enterKeyHint="next"
          readOnly={verifying} placeholder="输入登录邮箱" aria-label="登录邮箱"
          aria-describedby="workspace-email-login-help" className="min-w-0 flex-1 max-compact:min-h-11"
          onChange={(event) => reset(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (challenge) codeField.current?.focus();
            else void requestCode();
          }}
        />
        <Button type="button" size="sm" variant="secondary" busy={sending}
          disabled={verifying || cooldown > 0 || !address.trim()}
          className="shrink-0 tabular-nums max-compact:min-h-11" onClick={() => void requestCode()}>
          {cooldown > 0 ? `${cooldown} 秒后重发` : "获取验证码"}
        </Button>
      </div>
      <Input ref={codeField} value={digits} readOnly={verifying || sending}
        onChange={(event) => { setDigits(event.target.value.replace(/\D/g, "").slice(0, 6)); setError(""); }}
        inputMode="numeric" enterKeyHint="done" autoComplete="one-time-code"
        placeholder="6 位数字验证码" aria-label="登录验证码"
        className="min-w-0 font-mono tracking-[0.2em] max-compact:min-h-11" />
      {error ? <p role="alert" className="text-[13px] text-danger">{error}</p> : challenge && (
        <p role="status" className="text-[13px] leading-5 text-muted [overflow-wrap:anywhere]">
          {challenge.masked ? `若该邮箱可用于登录，请在 ${challenge.masked} 查收验证码。` : "若该邮箱可用于登录，请查收验证码。"}
        </p>
      )}
      <Button type="submit" variant="primary" size="lg" busy={verifying} disabled={sending || !ready}
        className="w-full justify-center gap-2 font-semibold">
        <span>验证并进入共享空间</span>
        <ArrowRight className="size-4 shrink-0" strokeWidth={2} />
      </Button>
      <p id="workspace-email-login-help" className="text-center text-xs leading-5 text-muted">
        请使用已绑定的邮箱。未绑定时可用 GitHub 已验证的主邮箱，收不到验证码时可先通过 GitHub 登录同步邮箱。
      </p>
    </form>
  );
}
