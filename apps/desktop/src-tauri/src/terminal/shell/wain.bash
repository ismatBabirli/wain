# Wain's terminal (#270): bash starts with this as its --init-file, so it
# reads what a login shell reads first, then puts on the marks Wain reads
# (OSC 133 and 633;E, the sequences VS Code prints).
if [[ -f /etc/profile ]]; then source /etc/profile; fi
if [[ -f ~/.bash_profile ]]; then
  source ~/.bash_profile
elif [[ -f ~/.bash_login ]]; then
  source ~/.bash_login
elif [[ -f ~/.profile ]]; then
  source ~/.profile
elif [[ -f ~/.bashrc ]]; then
  source ~/.bashrc
fi

if [[ -z "$__wain_hooked" ]]; then
  __wain_hooked=1
  __wain_ran=
  __wain_armed=
  __wain_pre() {
    local code=$?
    if [[ -n "$__wain_ran" ]]; then builtin printf '\e]133;D;%s\a' "$code"; fi
    __wain_ran=
    __wain_armed=
    builtin printf '\e]133;A\a'
    if [[ "$PS1" != *'\e]133;B\a'* ]]; then PS1="$PS1"'\[\e]133;B\a\]'; fi
    return $code
  }
  # Armed last thing before the prompt, so the user's own PROMPT_COMMAND
  # never reads as a command they ran.
  __wain_post() {
    __wain_hist=$(HISTTIMEFORMAT= builtin history 1)
    __wain_armed=1
  }
  __wain_debug() {
    [[ -n "$__wain_armed" ]] || return 0
    __wain_armed=
    # An empty Enter runs PROMPT_COMMAND straight away: nothing was run.
    [[ "$BASH_COMMAND" == __wain_pre* ]] && return 0
    __wain_ran=1
    local line
    line=$(HISTTIMEFORMAT= builtin history 1)
    if [[ "$line" == "$__wain_hist" ]]; then
      # Kept out of history (a leading space under ignorespace, set +o
      # history): the newest entry is an older command.
      line=$BASH_COMMAND
    else
      line="${line#"${line%%[![:space:]]*}"}"
      line="${line#*[0-9][ *] }"
    fi
    builtin printf '\e]633;E;%s\a\e]133;C\a' "${line//[[:cntrl:]]/ }"
  }
  PROMPT_COMMAND="__wain_pre;${PROMPT_COMMAND:+$PROMPT_COMMAND;}__wain_post"
  trap '__wain_debug' DEBUG
fi
