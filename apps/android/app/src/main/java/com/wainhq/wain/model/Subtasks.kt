package com.wainhq.wain.model

import com.wainhq.wain.wire.PrMark
import com.wainhq.wain.wire.SessionItem

// crew.ts's `treeParent`, restated: a task another task started is its subtask.

/** The session `item` hangs under: its parent while that is live, else the one that adopted it when the parent was settled. */
fun treeParent(item: SessionItem, live: (String) -> Boolean): String? {
    val p = item.parentSessionId
    return if (p != null && live(p)) p else item.adoptedBy ?: p
}

/**
 * The PR a task answers for, crew.ts's `ownPr`: none for a subtask on its parent's branch, whose PR
 * the parent's row carries, so no second mark, Merge or card. Matched by the PR itself.
 */
fun ownPr(pr: PrMark?, parentPr: PrMark?): PrMark? =
    if (pr != null && parentPr != null && pr.url == parentPr.url && pr.number == parentPr.number) null else pr

/**
 * [ownPr] against the task `item` hangs under now ([treeParent]): with its own parent settled, the
 * one that adopted it, which is the row the Tasks sheet draws it under. `held` answers a session by
 * id, settled ones included; a settled parent carries no row, so the subtask keeps its PR then.
 */
fun ownPrUnder(item: SessionItem, pr: PrMark?, held: (String) -> SessionItem?, prOf: (SessionItem) -> PrMark?): PrMark? {
    if (pr == null) return null
    val parent = treeParent(item) { held(it)?.let { p -> p.archived != true } == true }
        ?.takeIf { it != item.sessionId }?.let(held)?.takeIf { it.archived != true } ?: return pr
    return ownPr(pr, prOf(parent))
}
