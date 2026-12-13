#!/usr/bin/env bash
# Builds a Wain Cloud machine image on the machine itself, whatever the
# provider (#256): run it on a fresh Ubuntu 24.04 (22.04 works too) as the user
# the machine will run as — root, or a user with passwordless sudo — then seal
# it and save the disk however the provider saves one. cloud-snapshot.sh does
# all three on boat; on Instabox the saved image is named `wain-cloud`.
#
#   bash cloud-image.sh            # build, start, check
#   ~/.local/bin/wain-cloud seal   # last, before saving the disk
#
# What lands: git, gh, Node.js with pnpm, Rust and Python for the projects
# agents work on; every agent Wain runs (`wain server install` knows them),
# signed in nowhere; `wain` and `wain-serve`, with the browser and ffmpeg the
# server fetches for itself. Only apt's packages land on the system disk;
# everything else goes under $HOME, since one provider caps the system disk at
# 10 GB. Point HOME at the big disk to move all of it.
#
# The server starts on its own at boot, once the control plane's files are
# there:
#   systemd running   `wain server install`'s user unit, kept up by linger,
#                     root included
#   no systemd        `~/.local/bin/wain-cloud boot --foreground` is the
#                     machine's start command (a container's CMD)
#
# Honours:
#   WAIN_VERSION  a cli-v* release to install (default: the newest)
#   WAIN_REF      a git ref to build wain and wain-serve from instead, here
#   NODE_MAJOR    Node.js line (default 24, the active LTS)

set -euo pipefail

NODE_MAJOR="${NODE_MAJOR:-24}"
BIN="$HOME/.local/bin"
SHARE="$HOME/.local/share"
STATE="$HOME/.wain"
# Every agent `wain server install` installs, by its id there. A Rust test in
# apps/cli holds this list to wain_proto::AGENTS, so a new agent fails it.
AGENTS="claude_code,codex,pi,fx,grok,opencode"

die() { printf 'cloud-image: %s\n' "$*" >&2; exit 1; }
step() { printf '\033[36m●\033[0m  %s\n' "$*"; }

[ "$(uname -s)" = Linux ] || die "Linux only"
case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64) ARCH=arm64 ;;
  *) die "unsupported architecture $(uname -m)" ;;
esac
command -v apt-get >/dev/null || die "needs apt (Ubuntu or Debian)"
if [ "$(id -u)" = 0 ]; then SUDO=(); else SUDO=(sudo -n); "${SUDO[@]}" true || die "needs root or passwordless sudo"; fi

# Big downloads unpack on the home disk, not a small /tmp.
mkdir -p "$BIN" "$SHARE" "$HOME/.cache/wain-image"
export TMPDIR="$HOME/.cache/wain-image"
export PATH="$BIN:$HOME/.cargo/bin:$PATH"

fetch() { curl -fsSL --retry 3 "$@"; }

step "System packages"
"${SUDO[@]}" env DEBIAN_FRONTEND=noninteractive apt-get update -qq
"${SUDO[@]}" env DEBIAN_FRONTEND=noninteractive DEBCONF_NOWARNINGS=yes apt-get install -y -qq --no-install-recommends \
  ca-certificates curl git unzip xz-utils jq procps less file openssh-client tzdata util-linux \
  build-essential pkg-config libssl-dev cmake python3 python3-pip python3-venv >/dev/null
"${SUDO[@]}" apt-get clean
"${SUDO[@]}" rm -rf /var/lib/apt/lists/*

step "Node.js $NODE_MAJOR and pnpm"
dist="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
sums=$(fetch "$dist/SHASUMS256.txt")
tarball=$(awk -v a="linux-$ARCH.tar.xz" '$2 ~ a"$" {print $2}' <<<"$sums")
[ -n "$tarball" ] || die "no Node.js $NODE_MAJOR build for linux-$ARCH"
fetch "$dist/$tarball" -o "$TMPDIR/$tarball"
(cd "$TMPDIR" && grep " $tarball\$" <<<"$sums" | sha256sum -c --quiet -) || die "Node.js checksum mismatch"
rm -rf "$SHARE/node" && mkdir -p "$SHARE/node"
tar -xJf "$TMPDIR/$tarball" -C "$SHARE/node" --strip-components 1
for b in node npm npx corepack; do ln -sf "$SHARE/node/bin/$b" "$BIN/$b"; done
# Globals beside every other home binary, so pnpm needs no PATH line.
npm config set prefix "$HOME/.local" >/dev/null
npm install -g --silent pnpm >/dev/null
npm cache clean --force >/dev/null 2>&1

step "Rust"
[ -x "$HOME/.cargo/bin/rustup" ] || fetch https://sh.rustup.rs | sh -s -- -y -q --no-modify-path --profile minimal >/dev/null 2>&1
rustup -q component add clippy rustfmt >/dev/null 2>&1

step "Wain"
# The release install even when building from source: it also puts the skill
# in place. WAIN_UPDATING skips the setup questions; the server starts below.
fetch 'https://www.wainhq.com/install.sh?via=cloud' | WAIN_UPDATING=1 WAIN_VERSION="${WAIN_VERSION:-}" sh >/dev/null
if [ -n "${WAIN_REF:-}" ]; then
  step "Building wain and wain-serve at $WAIN_REF"
  src=$(mktemp -d)
  git clone -q https://github.com/ismatbabirli/wain "$src"
  git -C "$src" checkout -q "$WAIN_REF"
  (cd "$src/apps/cli" && cargo build -q --release)
  # The server's own profile, as release-cli.yml builds it; a ref from before
  # it existed has only `release`.
  profile=release
  grep -q '^\[profile\.serve\]' "$src/apps/desktop/src-tauri/Cargo.toml" && profile=serve
  (cd "$src/apps/desktop/src-tauri" && cargo build -q --profile "$profile" --no-default-features --features serve --bin wain-serve)
  install -m 755 "$src/apps/cli/target/release/wain" "$src/apps/desktop/src-tauri/target/$profile/wain-serve" "$BIN/"
  rm -rf "$src"
fi

if [ -d /run/systemd/system ]; then
  # Linger is what starts the user manager at boot, before anyone logs in.
  "${SUDO[@]}" loginctl enable-linger "$(id -un)"
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
fi

step "gh and every agent, then the server"
# Each agent by the vendor installer Wain's own install runs, so each CLI's
# updater knows how it was installed. The installers see no /usr/local: boat's
# image carries its own root-owned copies there, and pi's installer failed
# trying to remove its one. The server's unit takes this PATH, so ours win.
# GROK_DEPLOYMENT_KEY would fetch an org's managed config into the image.
env -u GROK_DEPLOYMENT_KEY PATH="$BIN:$HOME/.cargo/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  wain server install --tools "gh,$AGENTS" </dev/null
# grok backs .bashrc up before adding its PATH line, whatever it held: on boat,
# the sandbox's own token.
rm -f "$HOME"/.bashrc.bak.[0-9]*

step "The start-up helper"
cat > "$BIN/wain-cloud" <<'HELPER'
#!/usr/bin/env bash
# Starts this Wain Cloud machine's server, with or without systemd, and seals
# the image. Written by cloud-image.sh.
#
#   wain-cloud boot [--foreground]   start the server; --foreground stays up
#                                    and keeps it up, for an init-less machine
#   wain-cloud wait-files            wait for the control plane's files
#   wain-cloud seal                  stop the server and clear what is this
#                                    machine's own, before saving the image
#   wain-cloud audit                 fail on any sign-in, key or token left in
#                                    $HOME; seal runs it last
#   wain-cloud check                 say what is installed and running
#   wain-cloud env                   the environment above, for a shell
set -u
STATE="$HOME/.wain"
# Every agent's own folder of binaries, beside ~/.local/bin.
AGENT_BINS="$HOME/.grok/bin:$HOME/.pi/agent/bin:$HOME/.opencode/bin"

environment() {
  export PATH="$HOME/.local/bin:$AGENT_BINS:$HOME/.cargo/bin:$PATH"
  # systemd makes /run/user/<uid>; without it only root may.
  if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
    XDG_RUNTIME_DIR=/run/user/$(id -u)
    [ -d "$XDG_RUNTIME_DIR" ] || [ "$(id -u)" = 0 ] || XDG_RUNTIME_DIR=/tmp/runtime-$(id -u)
    export XDG_RUNTIME_DIR
  fi
  # Claude Code refuses to skip permissions as root unless told it is boxed in.
  if [ "$(id -u)" = 0 ]; then export IS_SANDBOX=1; fi
}
environment

systemd() { [ -d /run/systemd/system ]; }

IDENTITY_FILE="${WAIN_CLOUD_IDENTITY_FILE:-/etc/instabox/identity}"

needs_machine_mark() { [ -e "$IDENTITY_FILE" ] || [ -e "$STATE/cloud-machine" ]; }

files_ready() {
  [ -s "$STATE/cloud.json" ] && [ -s "$STATE/serve-token" ] || return 1
  needs_machine_mark || return 0
  local id
  id=$(cat "$IDENTITY_FILE" 2>/dev/null) || return 1
  [ -n "$id" ] && [ "$(cat "$STATE/cloud-machine" 2>/dev/null)" = "$id" ]
}

# Instabox writes the mark last. A restored disk may already have both files
# from its source, so only a mark for this machine can release the server.
wait_files() {
  for _ in $(seq 60); do
    files_ready && return 0
    sleep 1
  done
  files_ready || ! needs_machine_mark
}

boot() {
  if systemd; then
    systemctl --user start wain
    return
  fi
  if [ "${1:-}" != --foreground ]; then
    wait_files && wain server start
    return
  fi
  # Keep the container up while provisioning and recheck credentials on restart.
  trap 'wain server stop; exit 0' TERM INT
  while :; do
    if ! wain server status >/dev/null 2>&1; then
      wait_files && wain server start
    fi
    sleep 5 & wait $!
  done
}

seal() {
  # Stopped before anything goes: without serve-port nothing finds a detached
  # server again. `wain server stop` would also remove systemd's unit.
  if systemd; then systemctl --user stop wain; else wain server stop; fi || exit 1
  # What the server wrote for this build machine alone: its token, port, lock,
  # exit notes and log. `bin` is the server's gh shim, and a gh login made
  # here would ride every machine; a machine reaches GitHub through its own
  # token. `relay` and `share-links` hold the server's relay keys: kept, every
  # machine would share one public address, and its share links, and the keys
  # behind them.
  rm -rf "$STATE/sessions" "$STATE"/serve-* "$STATE/serve.lock" "$STATE/cloud.json" "$STATE/cloud-machine" "$STATE/wain.sock" \
    "$STATE/tunnel-url" "$STATE"/*.log "$STATE/bin" "$STATE/relay" "$STATE/share-links" "$HOME/.config/gh/hosts.yml" \
    "$HOME/.cache/wain-image" "$HOME"/.*_history "$HOME/.lesshst" "$HOME/.claude/backups"
  # Claude Code's install ids, kept, would make every machine one install to
  # Anthropic; it mints them again at its first run. Its backups carry them too.
  if [ -f "$HOME/.claude.json" ]; then
    jq 'del(.userID, .machineID, .firstStartTime)' "$HOME/.claude.json" > "$HOME/.claude.json.new" \
      && mv "$HOME/.claude.json.new" "$HOME/.claude.json" || exit 1
  fi
  audit || { echo "Not sealed: remove the above, then seal again." >&2; exit 1; }
  echo "Sealed: the next boot starts with no sessions and waits for the control plane's files."
}

# Every machine is made from this disk, so a sign-in left on it is everyone's.
# A task's agent signs in on its own machine, or takes the user's key.
audit() {
  local bad=0 f
  for f in .claude/.credentials.json .codex/auth.json .pi/agent/auth.json .grok/auth.json .fx/auth.json \
    .local/share/opencode/auth.json .config/opencode/auth.json .config/gh/hosts.yml .git-credentials \
    .config/git/credentials .netrc .docker/config.json .wain/account.json .wain/org-link.json \
    .wain/credentials.json .wain/mcp.json .wain/push.json .wain/serve-token .wain/cloud.json .wain/cloud-machine \
    .wain/relay .wain/share-links .wain/bin .wain/browser/logins; do
    [ -e "$HOME/$f" ] && { echo "found: ~/$f"; bad=1; }
  done
  # Made empty by the installers and the server; anything in them means an
  # agent ran here, or a secret was saved. ~/.claude itself stays: Claude
  # Code's installer makes it, and Wain's skill lives in it.
  for f in .claude/projects .claude/sessions .codex/sessions .wain/secrets .wain/sessions; do
    [ -n "$(find "$HOME/$f" -type f -print -quit 2>/dev/null)" ] && { echo "found: files in ~/$f"; bad=1; }
  done
  # Claude Code keeps an API-key or OAuth login here too.
  if jq -e '.oauthAccount // .primaryApiKey' "$HOME/.claude.json" >/dev/null 2>&1; then
    echo "found: a login in ~/.claude.json"; bad=1
  fi
  # Toolchains and packages are skipped: their test fixtures carry sample keys.
  local skip=( \( -name node_modules -o -path "$HOME/.rustup" -o -path "$HOME/.nvm" -o -path "$HOME/.cargo/registry"
    -o -path "$HOME/.local/share/node" -o -path "$HOME/.wain/chromium" -o -path "$HOME/.cache" -o -path "$HOME/.npm" \) -prune -o )
  while IFS= read -r f; do echo "found: $f"; bad=1; done < <(
    find "$HOME" "${skip[@]}" -type f \( -name 'id_*' ! -name '*.pub' -o -name '*.pem' -o -name '*.key' -o -name '.env' \
      -o -name '.env.*' -o -name '*_history' -o -name 'auth.json' -o -name '*credentials*' -o -name token \) -print)
  while IFS= read -r f; do echo "found a key or token in: $f"; bad=1; done < <(
    find "$HOME" "${skip[@]}" -type f -size -2M ! -path "$HOME/.local/bin/wain-cloud" -print0 \
      | xargs -0 -r grep -IlE -e '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----' \
        -e 'sk-ant-[A-Za-z0-9_-]{20,}|sk-(proj-)?[A-Za-z0-9_-]{32,}|xai-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}' \
        -e 'gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|_authToken=' \
        -e 'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.')
  [ "$bad" = 0 ] && echo "Audit: no sign-ins, keys, tokens, .env files or shell history in $HOME."
  [ "$bad" = 0 ]
}

check() {
  wain server status 2>&1 | head -n 1
  for t in git gh node pnpm cargo python3 claude codex pi fx grok opencode wain wain-serve; do
    printf '%-11s %s\n' "$t" "$(command -v "$t" || echo MISSING)"
  done
}

case "${1:-boot}" in
  boot) shift || true; boot "$@" ;;
  wait-files) wait_files ;;
  seal) seal ;;
  audit) audit ;;
  check) check ;;
  env)
    for v in PATH XDG_RUNTIME_DIR IS_SANDBOX; do
      [ -n "${!v:-}" ] && printf 'export %s=%q\n' "$v" "${!v}"
    done
    true ;;
  *) echo "usage: wain-cloud boot [--foreground] | wait-files | seal | audit | check | env" >&2; exit 2 ;;
esac
HELPER
chmod 755 "$BIN/wain-cloud"
eval "$("$BIN/wain-cloud" env)"

step "Shell setup"
for f in .profile .bashrc; do
  grep -qs '# wain-cloud' "$HOME/$f" && continue
  printf '\n# wain-cloud\n[ -x "$HOME/.local/bin/wain-cloud" ] && eval "$("$HOME/.local/bin/wain-cloud" env)"\n' >> "$HOME/$f"
done

if [ -d /run/systemd/system ]; then
  # Added to `wain server install`'s own unit, from the next boot: started
  # sooner, the server would wait a minute for files no build machine has.
  units="$HOME/.config/systemd/user/wain.service.d"
  mkdir -p "$units"
  {
    printf '[Service]\nExecStartPre=%s wait-files\n' "$BIN/wain-cloud"
    if [ "$(id -u)" = 0 ]; then printf 'Environment=IS_SANDBOX=1\n'; fi
  } > "$units/cloud.conf"
  systemctl --user daemon-reload
  [ "$(systemctl --user show wain --property=OOMPolicy --value)" = continue ] \
    || die "the unit has no OOMPolicy=continue; this wain predates the fix for agents' OOM kills"
fi

step "Checking"
for agent in claude codex pi fx grok opencode; do
  "$agent" --version >/dev/null 2>&1 || die "$agent did not install"
done
for _ in $(seq 30); do [ -s "$STATE/serve-token" ] && break; sleep 1; done
[ -s "$STATE/serve-token" ] || die "the server never wrote its token"
wain session ls >/dev/null 2>&1 || die "the server does not answer"

# The server fetches Chromium, the part of the browser pack this image lacks
# and ffmpeg at start, one after another, and says so in its log. Sealed
# before that lands, every machine made from the image would download it all
# again at its own start. ffmpeg comes last, and only where the image has none.
step "Waiting for the server to fetch its browser and ffmpeg"
server_log() {
  if [ -d /run/systemd/system ]; then journalctl --user -u wain -o cat --no-pager 2>/dev/null; else cat "$STATE/server.log" 2>/dev/null; fi
}
fetched() {
  log=$(server_log) || return 1
  if grep -qE '(Chromium|\[ffmpeg\] .*) is not ready|waits for its first use' <<<"$log"; then
    grep -E 'is not ready|waits for its first use|download err\]' <<<"$log" | tail -n 4 >&2
    die "the server did not fetch its browser and ffmpeg; see its log"
  fi
  grep -q '\[headless\] Chromium is ready' <<<"$log" || return 1
  command -v ffmpeg >/dev/null || grep -q '^\[ffmpeg\] .* ready at ' <<<"$log"
}
for _ in $(seq 1200); do fetched && break; sleep 1; done
fetched || die "the server's log says no browser and ffmpeg after 20 minutes. One that predates fetching them at start fetches nothing: set WAIN_REF, or a WAIN_VERSION that carries it"

"$BIN/wain-cloud" check
rm -rf "$TMPDIR"
step "Done. Run 'wain-cloud seal' last, before saving the disk."
