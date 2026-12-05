import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { end, keep, answer, useQuestion } from "@/lib/terminalAsk";

/// The close and paste questions, mounted once.
export default function TerminalQuestions() {
  const q = useQuestion();
  const lines = q?.kind === "paste" ? q.text.replace(/\n+$/, "").split("\n").length : 0;
  return (
    <AlertDialog
      open={q !== null}
      onOpenChange={(open) => {
        if (open || !q) return;
        if (q.kind === "paste") q.answer(false);
        else answer();
      }}
    >
      <AlertDialogContent>
        {q?.kind === "close" && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <code className="font-mono">{q.command}</code> is still running.
              </AlertDialogTitle>
              <AlertDialogDescription>
                Keep running moves it to + → Running terminals. End it stops it and closes the terminal.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogAction variant="ghost" className="text-destructive hover:text-destructive" onClick={() => void end(q.id)}>
                End it
              </AlertDialogAction>
              {/* The dialog focuses its Cancel, so Enter takes the safe answer. */}
              <AlertDialogCancel variant="default" onClick={() => void keep(q.id)}>
                Keep running
              </AlertDialogCancel>
            </AlertDialogFooter>
          </>
        )}
        {q?.kind === "paste" && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>Paste {lines} lines?</AlertDialogTitle>
              <AlertDialogDescription>Each line runs as its own command.</AlertDialogDescription>
            </AlertDialogHeader>
            <pre className="max-h-40 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-[0.75rem] whitespace-pre-wrap">
              {q.text}
            </pre>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => q.answer(false)}>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => q.answer(true)}>
                Paste
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
