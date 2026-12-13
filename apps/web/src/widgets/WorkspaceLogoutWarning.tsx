import { useWorkspaceStore } from "@/entities/workspace/store";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui";

export function WorkspaceLogoutWarning() {
  const warning = useWorkspaceStore((s) => s.logoutWarning);
  const dismiss = useWorkspaceStore((s) => s.dismissLogoutWarning);
  const retry = useWorkspaceStore((s) => s.retryLogout);
  const changed = warning === "accountChanged";
  const busy = warning === "retrying";
  return (
    <Dialog open={Boolean(warning)} onOpenChange={(open) => { if (!open && !busy) dismiss(); }}>
      <DialogContent size="sm">
        <DialogHeader className="gap-2 border-0">
          <DialogTitle>{changed ? "浏览器账号已切换" : "服务器尚未确认退出"}</DialogTitle>
          <DialogDescription>
            {changed
              ? "已停止重试，当前浏览器中的新账号未退出。"
              : "此页已退出共享空间。刷新页面后仍可能自动登录，请联网后重试退出。"}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="max-narrow:px-4">
          <DialogClose asChild>
            <Button className="min-h-11" disabled={busy}>{changed ? "知道了" : "关闭"}</Button>
          </DialogClose>
          {!changed && (
            <Button className="min-h-11" variant="primary" busy={busy} onClick={() => void retry()}>
              重试退出
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
