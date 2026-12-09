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
import { answerSettle, useSettleAsk } from "@/lib/cloud";

/// Settling a Cloud task deletes its machine (#256), so where the machine
/// holds work GitHub doesn't, the settle waits on this. Keep it leaves the
/// task as it was; it lives in `App` so it outlives the row that asked.
export default function CloudSettleDialog() {
  const ask = useSettleAsk();
  return (
    <AlertDialog open={ask !== null} onOpenChange={(open) => !open && answerSettle(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this Cloud machine?</AlertDialogTitle>
          <AlertDialogDescription>
            Settling deletes the machine.{" "}
            {ask?.lost && <><span className="text-destructive">{ask.lost}</span> will be deleted with it.{" "}</>}
            The task and everything it said stay.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction destructive onClick={() => answerSettle(true)}>
            Delete anyway
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
