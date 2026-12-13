import { useRef, useState, type ReactElement } from "react";
import { useLaneStore } from "@/entities/lane/store";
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
  DialogTrigger,
} from "@/shared/ui";

const actions = {
  leave: ["退出当前直连房间？", "确认退出"],
  replace: ["退出当前房间并新建？", "退出并新建"],
  join: ["退出当前房间并加入邀请？", "退出并加入"],
  logout: ["退出账号并关闭直连房间？", "退出账号并关闭房间"],
} as const;

function Confirmation({ action, perform }: { action: keyof typeof actions; perform: () => void }) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <DialogContent size="sm"
      onOpenAutoFocus={() => {
        if (action === "join" && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
      }}
      onCloseAutoFocus={(event) => {
        if (action === "join" && opener.current?.isConnected) {
          event.preventDefault();
          opener.current.focus({ preventScroll: true });
        }
      }}>
      <DialogHeader className="gap-2 border-0">
        <DialogTitle>{actions[action][0]}</DialogTitle>
        <DialogDescription>
          本页的直连消息、草稿和临时文件将被清除，未完成的传输会中断。已下载的文件不受影响。
        </DialogDescription>
      </DialogHeader>
      <DialogFooter className="max-narrow:px-4">
        <DialogClose asChild>
          <Button className="min-h-11">取消</Button>
        </DialogClose>
        <Button className="min-h-11" variant="danger" onClick={perform}>
          {actions[action][1]}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function PrivateInviteConfirmation() {
  const join = useWorkspaceStore((s) => s.pendingP2PInvite);
  const cancel = useWorkspaceStore((s) => s.cancelP2PInvite);
  if (!join) return null;
  const accept = () => {
    if (useWorkspaceStore.getState().pendingP2PInvite !== join) return;
    join();
    const ui = useLaneStore.getState();
    ui.setActiveLane("p2p");
    ui.setMobileView("chat");
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancel(); }}>
      <Confirmation action="join" perform={accept} />
    </Dialog>
  );
}

export function PrivateRoomAction({
  action,
  children,
}: {
  action: "leave" | "replace" | "logout";
  children: ReactElement;
}) {
  const epoch = useWorkspaceStore((s) => s.p2pSessionEpoch);
  const [confirmEpoch, setConfirmEpoch] = useState<number | null>(null);

  const perform = () => {
    const session = useWorkspaceStore.getState();
    if (session.p2pSessionEpoch !== epoch) return;
    setConfirmEpoch(null);
    if (action === "logout") {
      void session.logout();
    } else if (action === "replace") {
      useLaneStore.getState().setMobileView("chat");
      void session.createP2PRoom();
    } else {
      session.leaveP2PRoom();
      useLaneStore.getState().setMobileView("list");
    }
  };

  return (
    <Dialog
      open={confirmEpoch === epoch}
      onOpenChange={(open) => {
        if (!open) setConfirmEpoch(null);
        else if (useWorkspaceStore.getState().p2pAesKey) setConfirmEpoch(epoch);
        else perform();
      }}
    >
      <DialogTrigger asChild>{children}</DialogTrigger>
      <Confirmation action={action} perform={perform} />
    </Dialog>
  );
}
