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
import { answerSleep, useSleepAsk } from "@/lib/sleepConfirm";

/// Sleeping stops live work (#396), and the server names it before anything
/// is touched: this asks with those lines on the table. Keep awake leaves
/// the session as it was; it lives in `App` so it outlives the row that asked.
export default function SleepConfirmDialog() {
  const ask = useSleepAsk();
  return (
    <AlertDialog open={ask !== null} onOpenChange={(open) => !open && answerSleep(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Sleep this session?</AlertDialogTitle>
          <AlertDialogDescription>
            Sleeping stops its agent, terminals and what they started. Still running:
            {ask?.blocked.map((line) => (
              <span key={line} className="block text-foreground">{line}</span>
            ))}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep awake</AlertDialogCancel>
          <AlertDialogAction destructive onClick={() => answerSleep(true)}>
            Sleep anyway
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
