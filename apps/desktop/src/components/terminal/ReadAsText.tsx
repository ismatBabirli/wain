import { useEffect, useRef } from "react";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/// A terminal's scrollback as a plain document, to move through line by line
/// with a screen reader or the arrow keys, and to select from freely.
export default function ReadAsText({ title, text, onClose }: { title: string; text: string | null; onClose: () => void }) {
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // At the end, where the newest output is.
    if (text !== null) requestAnimationFrame(() => area.current?.setSelectionRange(text.length, text.length));
  }, [text]);
  return (
    <Dialog open={text !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[min(56rem,90vw)]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>The output as plain text, newest at the end.</DialogDescription>
        </DialogHeader>
        <textarea
          ref={area}
          readOnly
          value={text ?? ""}
          aria-label={`${title} output`}
          className="h-[60vh] w-full resize-none rounded-lg bg-(--term-bg) p-3 font-mono text-[0.8125rem] leading-snug text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        />
      </DialogContent>
    </Dialog>
  );
}
