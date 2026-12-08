import type { ReactNode } from "react";
import { CircleAlert, cn } from "../shared/index";

/**
 * Shared inline error block used across the app.
 *
 * Renders nothing when there is no message, so callers can use it inside
 * conditional guards or render it unconditionally with a nullable message.
 * Pass `children` for richer content (details disclosure, lists, ...).
 */
export function InlineErrorNotice({
  children,
  className,
  message
}: {
  children?: ReactNode;
  className?: string;
  message?: string | null;
}) {
  const detail = typeof message === "string" ? message.trim() : "";
  if (!detail && !children) {
    return null;
  }

  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12px] text-destructive",
        className
      )}
      role="alert"
    >
      <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">{children ?? detail}</div>
    </div>
  );
}

/**
 * Warning block for destructive confirmation dialogs.
 *
 * Shares the destructive palette with `InlineErrorNotice` but keeps the
 * "headline + detail rows" layout used by delete/reset dialogs.
 */
export function DestructiveConfirmNotice({
  children,
  className,
  title
}: {
  children?: ReactNode;
  className?: string;
  title: ReactNode;
}) {
  return (
    <div className={cn("rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5", className)}>
      <div className="flex items-start gap-2 text-[12px] font-medium text-destructive">
        <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{title}</span>
      </div>
      {children ? <div className="mt-2 space-y-1 text-[11px] text-muted-foreground">{children}</div> : null}
    </div>
  );
}
