# Wain's terminal: the user's .zprofile, read from their own ZDOTDIR.
__wain_ours="$ZDOTDIR"
if [[ -f "$WAIN_USER_ZDOTDIR/.zprofile" ]]; then
  ZDOTDIR="$WAIN_USER_ZDOTDIR"
  source "$ZDOTDIR/.zprofile"
  WAIN_USER_ZDOTDIR="$ZDOTDIR"
fi
ZDOTDIR="$__wain_ours"
