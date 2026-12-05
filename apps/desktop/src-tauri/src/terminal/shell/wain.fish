# Wain's terminal (#270): the marks Wain reads, run after the user's config.
function __wain_preexec --on-event fish_preexec
    printf '\e]633;E;%s\a\e]133;C\a' (string replace -ar '[[:cntrl:]]' ' ' -- "$argv")
end
function __wain_postexec --on-event fish_postexec
    printf '\e]133;D;%s\a' $status
end
function __wain_prompt --on-event fish_prompt
    printf '\e]133;A\a'
end
