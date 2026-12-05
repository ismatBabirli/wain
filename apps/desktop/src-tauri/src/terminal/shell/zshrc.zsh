# Wain's terminal: the user's .zshrc, then the marks Wain reads (OSC 133 and
# 633;E, the sequences VS Code prints), then ZDOTDIR handed back for good so
# .zlogin and every zsh started from here read the user's own files.
if [[ -f "$WAIN_USER_ZDOTDIR/.zshrc" ]]; then
  ZDOTDIR="$WAIN_USER_ZDOTDIR"
  source "$ZDOTDIR/.zshrc"
  WAIN_USER_ZDOTDIR="$ZDOTDIR"
fi
ZDOTDIR="$WAIN_USER_ZDOTDIR"
unset WAIN_USER_ZDOTDIR __wain_ours

if [[ -z "$__wain_hooked" ]]; then
  __wain_hooked=1
  __wain_ran=
  # First of the precmd hooks, so no theme's hook has touched $? yet.
  __wain_status() {
    local code=$?
    if [[ -n "$__wain_ran" ]]; then
      builtin printf '\e]133;D;%s\a' "$code"
    fi
    __wain_ran=
    builtin printf '\e]133;A\a'
    return $code
  }
  # Last, since prompt themes rebuild PS1 in their own precmd.
  __wain_prompt() {
    if [[ "$PS1" != *$'\e]133;B\a'* ]]; then
      PS1="$PS1%{"$'\e]133;B\a'"%}"
    fi
  }
  __wain_preexec() {
    __wain_ran=1
    builtin printf '\e]633;E;%s\a\e]133;C\a' "${1//[[:cntrl:]]/ }"
  }
  precmd_functions=(__wain_status $precmd_functions __wain_prompt)
  preexec_functions+=(__wain_preexec)
fi
