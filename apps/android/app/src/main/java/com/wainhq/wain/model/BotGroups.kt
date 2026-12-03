package com.wainhq.wain.model

// The desktop's bot group rules (#183, `src/lib/bots.ts`), restated so the Bots tab files bots
// exactly as the sidebar does. A group is only the name its bots share, matched in any case.

/** A group's identity: its name trimmed and in any case, as the server matches it. Null is ungrouped, a blank name included. */
fun groupKey(group: String?): String? = group?.trim()?.lowercase()?.ifEmpty { null }

/** One run of the Bots tab: the ungrouped bots, under no header, or a group, named as its first bot spells it. */
data class BotSection<T>(val key: String?, val name: String?, val items: List<T>)

/**
 * The bots as the tab draws them: the ungrouped run first, then each group where its first bot
 * sits. The same name on two servers is one group. A run with no bots is left out.
 */
fun <T> botSections(list: List<T>, groupOf: (T) -> String?): List<BotSection<T>> {
    val ungrouped = mutableListOf<T>()
    val groups = LinkedHashMap<String, Pair<String, MutableList<T>>>()
    for (item in list) {
        val group = groupOf(item)
        val key = groupKey(group)
        if (key == null) ungrouped += item
        else groups.getOrPut(key) { group!!.trim() to mutableListOf() }.second += item
    }
    val lead = if (ungrouped.isEmpty()) emptyList() else listOf(BotSection<T>(null, null, ungrouped))
    return lead + groups.map { (key, g) -> BotSection(key, g.first, g.second) }
}

/**
 * Why `name` cannot name a new group, or a renamed one whose key is `own`: it is blank, or another
 * group's in any case. Worded as the Android boards word it.
 */
fun groupNameProblem(name: String, groups: List<String>, own: String? = null): String? {
    val key = groupKey(name) ?: return "A group needs a name."
    return if (key != own && groups.any { groupKey(it) == key }) "A group with that name already exists." else null
}

private val separator = Regex("""^(?:\s*[:\-·]\s*|\s+)(\S.*)$""", RegexOption.DOT_MATCHES_ALL)

/**
 * A grouped bot's name with its group's name, and a separator after it, off the front: in Wain,
 * "Wain: Senior Engineer" reads "Senior Engineer" and "Wain Manager" reads "Manager". The whole
 * name where it does not start with the group's, or nothing would be left.
 */
fun shortName(name: String, group: String): String {
    val head = name.trim()
    val lead = group.trim()
    if (lead.isEmpty() || !head.startsWith(lead, ignoreCase = true)) return name
    return separator.find(head.substring(lead.length))?.groupValues?.get(1) ?: name
}

/** One group's names, short where that leaves no two alike: two that would read the same keep their whole names. */
fun shortNames(names: List<String>, group: String): List<String> {
    val short = names.map { shortName(it, group).lowercase() }
    return names.mapIndexed { i, n -> if (short.count { it == short[i] } == 1) shortName(n, group) else n }
}

/** What a collapsed group's header says it hides: each mark on its own, both where both apply. */
data class RollUp(val asking: Boolean, val unread: Boolean) {
    /** TalkBack's words for it, after the header's name and state. */
    val spoken: String get() = listOfNotNull("needs you".takeIf { asking }, "unread".takeIf { unread }).joinToString(", ")
}
