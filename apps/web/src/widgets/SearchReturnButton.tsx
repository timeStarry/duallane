import { ArrowLeft, X } from "lucide-react";
import { useLaneStore } from "@/entities/lane/store";
import { clearSearchReturn, reopenSearch, useSearchReturn } from "@/entities/workspace/search-return";
import { Button, IconButton } from "@/shared/ui";

export function SearchReturnButton({ thread = false }: { thread?: boolean }) {
  const saved = useSearchReturn();
  const inThread = useLaneStore((s) => s.inspectorOpen && s.inspectorTab === "thread" && Boolean(s.inspectorThreadRootId));
  if (!saved || saved.returning || inThread !== thread) return null;
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 border-b border-line bg-surface px-2">
      <Button variant="ghost" size="lg" data-search-return="" onClick={reopenSearch} aria-label="返回搜索结果"
        className="min-w-0 flex-1 justify-start px-2 text-[13px] font-medium text-shared">
        <ArrowLeft size={16} className="shrink-0" aria-hidden="true" />
        <span className="shrink-0">返回搜索结果</span>
        <span className="min-w-0 truncate text-xs font-normal text-muted">{saved.query}</span>
      </Button>
      <IconButton size="lg" label="关闭搜索返回栏" onClick={clearSearchReturn}>
        <X size={16} aria-hidden="true" />
      </IconButton>
    </div>
  );
}
