package com.wainhq.wain

import androidx.compose.ui.text.LinkAnnotation
import com.wainhq.wain.model.AgentSignIn
import com.wainhq.wain.model.BotItem
import com.wainhq.wain.model.CloudAccounts
import com.wainhq.wain.model.SignInEnded
import com.wainhq.wain.model.SignInStarted
import com.wainhq.wain.model.botItems
import com.wainhq.wain.model.buildTurns
import com.wainhq.wain.ui.CloudOrgs
import com.wainhq.wain.ui.CloudText
import com.wainhq.wain.ui.GitHubCard
import com.wainhq.wain.ui.GitHubOwner
import com.wainhq.wain.ui.GitHubRepos
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.CloudGitHubLost
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Settings › Cloud's GitHub card (#254): reading the server's answers, each row's words, and a task's lost-access line. */
class CloudTest {
    private inline fun <reified T> decode(json: String): T = decodeOrNull<T>(wireJson.parseToJsonElement(json))!!

    private fun event(id: String, payload: String): AgentEvent =
        AgentEvent.decode(wireJson.parseToJsonElement("""{"id":"$id","sessionId":"s","payload":$payload}"""))!!

    @Test fun cardReadsAsTheSiteAnswersIt() {
        val card = decode<GitHubCard>("""
            {"account":{"id":42,"login":"ismatBabirli"},"canManage":true,"owners":[
              {"id":500,"login":"plorigo","type":"Organization","avatar":"https://avatars.githubusercontent.com/u/500",
               "state":"connected","repos":"all","manageUrl":"https://github.com/organizations/plorigo/settings/installations/7"},
              {"id":42,"login":"ismatBabirli","type":"User","state":"connected","repos":3,"manageUrl":null},
              {"id":600,"login":"chatale-ai","type":null,"state":"not_installed","repos":null,"manageUrl":null,"later":1}]}
        """)
        assertEquals("Linked as ismatBabirli", CloudText.account(card.account))
        assertEquals(
            listOf("GitHub organization · All repositories", "GitHub account · 3 repositories", "Not connected"),
            card.owners.map(CloudText::owner),
        )
        assertEquals(listOf(true, true, false), card.owners.map { it.connected })
    }

    @Test fun accountAndOwnerWords() {
        assertEquals("Not linked", CloudText.account(null))
        assertEquals("Linked", CloudText.account(decode("""{"id":43,"login":null}""")))
        assertEquals("GitHub account · 1 repository", CloudText.owner(decode<GitHubOwner>("""{"id":1,"login":"octo","type":"User","state":"connected","repos":1}""")))
        assertEquals("Not connected", CloudText.owner(decode<GitHubOwner>("""{"id":1,"login":"acme","type":"Organization","state":"suspended","repos":null}""")))
        assertEquals("Disconnect plorigo from Plorigo?", CloudText.disconnect("plorigo", "Plorigo"))
    }

    @Test fun orgsSignedOutAndIn() {
        assertFalse(decode<CloudOrgs>("""{"signedIn":false,"orgs":[],"siteUrl":"https://wainhq.com"}""").signedIn)
        val signedIn = decode<CloudOrgs>("""
            {"signedIn":true,"orgs":[{"id":"o1","name":"Plorigo","slug":"plorigo","manage":true}],
             "createOrgUrl":"https://wainhq.com/app/new","linkGithubUrl":"https://wainhq.com/app/link-github"}
        """)
        assertEquals(listOf("Plorigo"), signedIn.orgs.map { it.name })
        assertEquals("https://wainhq.com/app/link-github", signedIn.linkGithubUrl)
        // Settings shows Cloud only when available: signed in, and not closed to the account.
        assertFalse(decode<CloudOrgs>("""{"signedIn":false}""").available)
        assertTrue("an older server sends no open", signedIn.available)
        assertFalse(decode<CloudOrgs>("""{"signedIn":true,"open":false,"orgs":[]}""").available)
    }

    @Test fun reposPage() {
        val repos = decode<GitHubRepos>("""
            {"selection":"selected","repos":[{"id":1,"fullName":"chatale-ai/chatale-app","private":true},
                                              {"id":2,"fullName":"chatale-ai/chatale-api","private":false}]}
        """)
        assertEquals(listOf("chatale-app", "chatale-api"), repos.repos.map { CloudText.repoName(it.fullName, "Chatale-AI") })
        assertEquals("Chatale AI's Cloud machines can reach these 2. Each task gets one of them.", CloudText.reposNote("Chatale AI", 2))
        assertEquals("Chatale AI's Cloud machines can reach this one. Each task gets one of them.", CloudText.reposNote("Chatale AI", 1))
    }

    /** The same colour the desktop's `badgeOf` picks for the same id. */
    @Test fun badgeMatchesTheDesktop() {
        assertEquals(1, CloudText.badge("org-plorigo"))
        assertEquals(0, CloudText.badge("Zx81LmPq0aaBcD"))
        assertEquals(5, CloudText.badge("9c4f2e0e-77aa-4c51-b8f3-0d5c3b1e2f19"))
    }

    @Test fun lostAccessLine() {
        val events = listOf(
            event("p", """{"type":"user_message","text":"fix it"}"""),
            event("l", """{"type":"cloud_github_lost","repo":"plorigo/wain","reason":"unlinked","message":"Lost access to plorigo/wain: your GitHub account is no longer linked."}"""),
        )
        val lost = (events[1].payload as Payload.CloudGitHubLostLine).lost
        val words = CloudText.lost(lost)
        assertEquals("Lost access to plorigo/wain: your GitHub account is no longer linked. Link GitHub", words.text)
        assertEquals(listOf(CloudText.LINK_GITHUB), words.getLinkAnnotations(0, words.length).map { (it.item as LinkAnnotation.Url).url })
        val push = CloudGitHubLost("plorigo/wain", "no_push", "Lost access to plorigo/wain: you can't push to it any more.")
        assertTrue("only unlinked offers Link GitHub", CloudText.lost(push).getLinkAnnotations(0, 200).isEmpty())
        // A line under its turn, and its own row in a bot's chat.
        val turns = buildTurns(events, busy = false)
        assertEquals(1, turns.size)
        assertEquals(lost, turns[0].segments.single().cards.single().cloudLost)
        assertTrue(botItems(events).any { it is BotItem.CloudLost && it.lost == lost })
    }

    // Agent sign-in (#257)

    @Test fun accountsDecodeAndSayHowEachSignsIn() {
        val answer = decode<CloudAccounts>("""
        {"accounts":[
          {"provider":"anthropic","name":"Anthropic","agent":"claude_code","agentName":"Claude","key":{"last4":"4f2a","addedAt":"2026-12-01T10:00:00.000Z"},"way":"key"},
          {"provider":"openai","name":"OpenAI","agent":"codex","agentName":"Codex","key":null,"way":"machine","aNewerField":1}
        ]}
        """)
        val words = com.wainhq.wain.model.CloudText
        assertEquals(listOf("API key ····4f2a · in your Vault", "Signs in on each machine"), answer.accounts.map(words::accountLine))
        // Vault's Cloud keys line names the harness the key serves, not the site's short name.
        assertEquals("····4f2a · Claude Code on your Cloud tasks", words.keyDetail(answer.accounts[0]))
        assertEquals(
            "These are yours, not Plorigo's. API keys let your bots' Cloud tasks run without you. Anthropic and OpenAI bill you for them.",
            words.accountsNote("Plorigo"),
        )
        assertTrue(words.accountsNote("Plorigo", boat = true).endsWith("Anthropic and OpenAI bill you for them, and Boat bills you for tasks on your Boat."))
        assertTrue(words.keyPage("openai").startsWith("https://platform.openai.com/"))
    }

    @Test fun signInWordsAndAnswers() {
        val words = com.wainhq.wain.model.CloudText
        assertEquals("Claude", words.signInName("claude_code"))
        assertNull("only agents a key serves get a card", words.signInName("grok"))
        assertEquals("codex", words.program("codex"))
        assertEquals(
            "Claude Code on this Cloud machine needs you to sign in. Your sign-in stays on this machine. Wain never sees or keeps it.",
            words.signInBody("claude_code"),
        )
        assertTrue(decode<List<AgentSignIn>>("""[{"harness":"claude_code","way":null,"signingIn":false,"needed":true}]""").single().needed)
        // No terminal means the agent is already signed in: the message goes.
        assertNull(decode<SignInStarted>("""{"terminal":null,"url":null}""").terminal)
        assertEquals("signed_in", decode<SignInEnded>("""{"harness":"claude_code","state":"signed_in","sessionId":"s1"}""").state)
    }

    /** The signed-in line sits under its turn, as the lost-access line does, and is its own row in a bot's chat. */
    @Test fun signedInLine() {
        val events = listOf(
            event("p", """{"type":"user_message","text":"fix it"}"""),
            event("l", """{"type":"agent_signed_in","harness":"claude_code"}"""),
        )
        assertEquals("claude_code", (events[1].payload as Payload.AgentSignedIn).harness)
        assertEquals("claude_code", buildTurns(events, busy = false)[0].segments.single().cards.single().signedIn)
        assertTrue(botItems(events).any { it is BotItem.SignedIn && it.harness == "claude_code" })
    }
}
