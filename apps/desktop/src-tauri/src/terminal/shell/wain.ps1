# Wain's terminal (#270): the marks Wain reads, put on after the user's
# profile. The prompt says where the line begins and how the last command
# ended; Enter says a command starts.
$global:__WainRan = $false
$global:__WainPrompt = $function:prompt
function global:prompt {
    $ok = $?
    $code = if ($ok) { 0 } elseif ($global:LASTEXITCODE) { $global:LASTEXITCODE } else { 1 }
    $e = [char]27; $b = [char]7
    $out = ''
    if ($global:__WainRan) { $out += "$e]133;D;$code$b" }
    $global:__WainRan = $false
    $out += "$e]133;A$b"
    $out += & $global:__WainPrompt
    $out += "$e]133;B$b"
    $out
}
if (Get-Module -ListAvailable PSReadLine) {
    Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
        $line = $null; $cursor = $null
        [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
        $e = [char]27; $b = [char]7
        $clean = $line -replace '[\x00-\x1f]', ' '
        [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
        if ($line.Trim()) {
            $global:__WainRan = $true
            [Console]::Write("$e]633;E;$clean$b$e]133;C$b")
        }
    }
}
