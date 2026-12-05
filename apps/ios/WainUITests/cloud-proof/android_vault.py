"""Drives the Android app through Cloud keys in Settings › Vault for the #257 proof, against the
scratch servers proof.sh starts (`TEST=vault proof.sh android light|dark [large]`): both keys under
the machine's secrets, the ⋯ menu, Auto and Settings › Cloud's "Cloud tasks use" as one setting,
and Remove's confirm. At 200%, the stacked rows. "Cloud keys in the phones' Vault" on "Android — tabs"."""
from droid import *  # noqa: F403

AUTO = "Let Cloud tasks use your Anthropic API key without asking"


def switch_on(words):
    """The switch's state: the dump puts its name on a child of the checkable node, which TalkBack merges."""
    held = None
    for n in nodes():
        if n.get("checkable") == "true":
            held = n
        elif words in (n.get("content-desc") or "") and held is not None:
            return held.get("checked") == "true"
    return None


def wait_checked(words, want, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if switch_on(words) == want:
            return True
        time.sleep(1)
    return False


def scroll_to(words, top=300):
    """Swipes until `words` shows, then brings it near the top."""
    for _ in range(5):
        n = find(words, timeout=2)
        if n not in (None, True):
            y = center(n)[1]
            if y > top + 50:
                adb("shell", "input", "swipe", "540", str(y), "540", str(top), "800")
                time.sleep(1)
            return
        adb("shell", "input", "swipe", "540", "1700", "540", "700", "600")
        time.sleep(1)
    fail(f"never scrolled to {words!r}")


scenario({"accounts": {"anthropic": {"last4": "4f2a", "way": "key"}, "openai": {"last4": "9c1e", "way": "machine"}}})
pair()
tap("Machines", timeout=30)
tap("Settings", exact=True)
tap("Vault", exact=True, timeout=30)
check("GITHUB_TOKEN", "the machine's secrets never listed", timeout=30)
if LARGE:
    scroll_to("Cloud keys")
check("Anthropic API key options", "no Cloud keys in Vault", timeout=30)
check("····4f2a · Claude Code on your Cloud tasks", "the key's line isn't as drawn")
if not wait_checked(AUTO, True):
    fail("Anthropic's Auto isn't on with its way at key")
if LARGE:
    shot("vault-largest-text")
    print("FAILS", len(fails))
    sys.exit(1 if fails else 0)
shot("vault")

tap("Anthropic API key options")
check("Replace", "no Replace in the key's menu")
check("Remove", "no Remove in the key's menu")
shot("vault-menu")
back()

# Auto off here is "Sign in on each machine" there, and API key picked there is Auto on here.
tap(AUTO)
if not wait_checked(AUTO, False):
    fail("Auto didn't turn off")
back()
tap("Cloud", exact=True, timeout=30)
scroll_to("Cloud tasks use, Sign in on each machine", top=900)
if find("Cloud tasks use, API key", timeout=2):
    fail("Settings › Cloud didn't follow Vault's Auto")
tap("Cloud tasks use, Sign in on each machine")
tap("API key", exact=True)
check("Cloud tasks use, API key", "Cloud tasks use didn't take API key")
back()
tap("Vault", exact=True, timeout=30)
check("Anthropic API key options", "no Cloud keys on coming back", timeout=30)
if not wait_checked(AUTO, True):
    fail("Vault didn't follow Cloud tasks use")

tap("Anthropic API key options")
tap("Remove", exact=True)
check("Remove your Anthropic API key?", "Remove didn't ask first")
check("It goes from Settings › Cloud as well. Your next Cloud task signs in on its machine.", "the confirm's words aren't as drawn")
shot("vault-remove")
tap("Remove", exact=True)
if find("Anthropic API key options", gone=True) is None:
    fail("the removed key stayed in Vault")
check("OpenAI API key options", "Remove took the other key too")
shot("vault-removed")

print("FAILS", len(fails))
sys.exit(1 if fails else 0)
