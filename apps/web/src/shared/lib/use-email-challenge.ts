import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "./api-v1";

export function emailError(error: unknown, fallback: string) {
  if (!(error instanceof ApiClientError)) return fallback;
  if (error.code === "network.unreachable") return "网络连接失败，请检查网络后重试";
  if (error.code === "email.smtp_unavailable") return "邮件服务暂不可用，请稍后重试";
  return error.status < 500 && error.code !== "request.failed" ? error.message : fallback;
}

type Challenge = { id: string; email: string; masked: string; resendAt: number };

type Send = (email: string) => Promise<{ challengeId: string; maskedEmail: string; resendAfterSeconds?: number }>;

export function useEmailChallenge(send: Send, locked: boolean) {
  const [address, setAddress] = useState("");
  const [challenge, setChallenge] = useState<Challenge>();
  const [digits, setDigits] = useState("");
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const revision = useRef(0);
  const emailField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);

  useEffect(() => () => { revision.current++; }, []);

  function focusCode(select = false) {
    // Don't pull focus back from another setting while a request is in flight.
    const field = codeField.current;
    if (!field || (document.activeElement !== document.body && !field.form?.contains(document.activeElement))) return;
    field.focus();
    if (select) field.select();
  }

  useEffect(() => {
    if (!challenge) return;
    focusCode();
    const update = () => {
      const left = Math.max(0, Math.ceil((challenge.resendAt - Date.now()) / 1000));
      setCooldown(left);
      if (left === 0) window.clearInterval(timer);
    };
    const timer = window.setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [challenge]);

  function reset(next: string) {
    revision.current++;
    setAddress(next);
    setChallenge(undefined);
    setSending(false);
    setDigits("");
    setCooldown(0);
    setNotice("");
    setError("");
  }

  async function requestCode() {
    const email = address.trim();
    if (sending || locked || cooldown > 0) return;
    if (!email || !emailField.current?.validity.valid) {
      setError("请输入有效的邮箱地址");
      emailField.current?.focus();
      return;
    }
    const attempt = ++revision.current;
    // Keep the dialog focus in this form before the send button becomes disabled.
    (codeField.current ?? emailField.current)?.focus({ preventScroll: true });
    setSending(true);
    setError("");
    setNotice("");
    try {
      const response = await send(email);
      if (revision.current !== attempt) return;
      if (!response.challengeId?.trim()) return setError("未能获取验证码，请重试");
      const seconds = response.resendAfterSeconds;
      const delay = typeof seconds === "number" && Number.isFinite(seconds)
        ? Math.max(0, Math.ceil(seconds)) : 60;
      setDigits("");
      setChallenge({ id: response.challengeId, email, masked: response.maskedEmail, resendAt: Date.now() + delay * 1000 });
      setCooldown(delay);
    } catch (failure) {
      if (revision.current === attempt) setError(emailError(failure, "未能发送验证码，请稍后重试"));
    } finally {
      if (revision.current === attempt) setSending(false);
    }
  }

  return {
    address, challenge, digits, setDigits, sending, cooldown, error, setError, notice, setNotice,
    emailField, codeField, focusCode, reset, requestCode,
  };
}
