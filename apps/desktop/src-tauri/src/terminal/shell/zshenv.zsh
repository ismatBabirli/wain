# Wain's terminal (#270). zsh reads this file from Wain's ZDOTDIR; it reads
# the user's own, then hands back. Any change the user's file makes to ZDOTDIR
# is kept as theirs.
__wain_ours="$ZDOTDIR"
if [[ -f "$WAIN_USER_ZDOTDIR/.zshenv" ]]; then
  ZDOTDIR="$WAIN_USER_ZDOTDIR"
  source "$ZDOTDIR/.zshenv"
  WAIN_USER_ZDOTDIR="$ZDOTDIR"
fi
ZDOTDIR="$__wain_ours"
