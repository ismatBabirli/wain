# Installs the `wain` CLI and its Claude Code skill on Windows: install.sh's
# twin, read beside it. The archive also carries `wain-serve`, and a first
# install ends in `wain setup`, which makes the machine a Wain server — except
# where the Wain app is installed, which runs its own.
#
#   irm https://www.wainhq.com/install.ps1 | iex
#
# Honours the same variables install.sh does:
#   WAIN_INSTALL_DIR      where the binaries land (default ~\.local\bin)
#   WAIN_VERSION          a specific release tag (default: the newest on the channel)
#   WAIN_CHANNEL          stable (default) or beta, which also takes stable releases
#   WAIN_CURRENT_VERSION  the tag already installed; stop unless the newest is newer
#   WAIN_UPDATING         set by `wain update`: no setup questions afterwards
#   WAIN_DOWNLOAD_BASE    where the channel files and `<tag>/<archive>` are
#                         fetched from (default R2), for a mirror or a test
#
# Everything sits in one function and errors are thrown, never `exit`: under
# `irm | iex` an `exit` closes the reader's own PowerShell window.

function Install-Wain {
  $ErrorActionPreference = "Stop"
  # Windows PowerShell 5.1 offers TLS 1.0 alone unless told otherwise.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  # The progress bar slows Invoke-WebRequest's download several times over.
  $ProgressPreference = "SilentlyContinue"

  $repo = "ismatbabirli/wain"
  $installDir = if ($env:WAIN_INSTALL_DIR) { $env:WAIN_INSTALL_DIR } else { Join-Path $HOME ".local\bin" }
  $channel = if ($env:WAIN_CHANNEL) { $env:WAIN_CHANNEL } else { "stable" }
  # R2, as install.sh reads it; GitHub's releases are the fallback until the
  # repo goes private (#268).
  $base = if ($env:WAIN_DOWNLOAD_BASE) { $env:WAIN_DOWNLOAD_BASE.TrimEnd("/") } else { "https://downloads.wainhq.com" }
  $github = "https://github.com/$repo/releases/download"
  if ($channel -notin "stable", "beta") { throw "WAIN_CHANNEL must be stable or beta, not '$channel'." }

  # x64 alone. Windows on Arm runs it under emulation, which serves until an
  # arm64 build ships.
  $arch = $env:PROCESSOR_ARCHITEW6432
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  if ($arch -notin "AMD64", "ARM64") { throw "unsupported architecture: $arch. wain builds for x64 Windows." }
  $target = "x86_64-pc-windows-msvc"

  # Whether tag $a is newer than tag $b: install.sh's `newer`. A beta sorts
  # below the release of its own version, so the release a beta led up to
  # replaces it and a stable hotfix never moves a beta install backwards.
  function Test-Newer([string]$a, [string]$b) {
    $a = $a -replace '^cli-v', ''; $b = $b -replace '^cli-v', ''
    if ($a -eq $b) { return $false }
    $coreA = ($a -split '-', 2)[0]; $coreB = ($b -split '-', 2)[0]
    if ($coreA -eq $coreB) {
      if ($a -eq $coreA) { return $true }
      if ($b -eq $coreB) { return $false }
    }
    # Four numeric fields, the fourth a beta's number (`0.12.0-beta.2`), as
    # install.sh's `sort -k1,1n -k2,2n -k3,3n -k4,4n` compares them.
    $fields = {
      param($v)
      $parts = ($v -replace '-[a-z]+\.', '.') -split '\.'
      0..3 | ForEach-Object { $n = 0; if ($_ -lt $parts.Count) { [void][int]::TryParse($parts[$_], [ref]$n) }; $n }
    }
    $fa = & $fields $a; $fb = & $fields $b
    for ($i = 0; $i -lt 4; $i++) {
      if ($fa[$i] -ne $fb[$i]) { return $fa[$i] -gt $fb[$i] }
    }
    return $false
  }

  # R2's channel file, which on beta already holds the newer of the two
  # channels. Failing that, every `cli-v*` tag from GitHub's releases API,
  # never `/releases/latest/`: the app and the CLI publish into one repo, so
  # that URL belongs to whichever went out last. Compared rather than taken in
  # API order, which is not version order. A beta tag carries a `-` after the
  # version.
  function Resolve-Version {
    try {
      $v = (Invoke-RestMethod -UseBasicParsing "$base/cli/$channel.json").version
      if ($v) { return "cli-v$v" }
    } catch {}
    $releases = Invoke-RestMethod -UseBasicParsing "https://api.github.com/repos/$repo/releases?per_page=100"
    $tags = $releases | ForEach-Object { $_.tag_name } | Where-Object { $_ -like "cli-v*" }
    if ($channel -ne "beta") { $tags = $tags | Where-Object { $_ -notmatch '^cli-v[^-]*-' } }
    $best = $null
    foreach ($tag in $tags) { if (-not $best -or (Test-Newer $tag $best)) { $best = $tag } }
    return $best
  }

  # From the binary itself, so the skill always describes the CLI installed.
  # Run on the up-to-date path too, since `wain update` re-running this is the
  # only thing that rewrites a deleted or stale one.
  function Install-Skill {
    & (Join-Path $installDir "wain.exe") skill install
    if ($LASTEXITCODE) { Write-Host "Note: the skill could not be installed. Run 'wain skill install' by hand." }
  }

  # The user's PATH in the registry, so new terminals find wain, and this
  # session's too. Compared entry by entry, case and a trailing `\` aside.
  function Add-ToPath {
    $norm = { param($p) $p.TrimEnd("\").ToLowerInvariant() }
    $user = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @($user -split ";" | Where-Object { $_ })
    if (-not ($entries | Where-Object { (& $norm ([Environment]::ExpandEnvironmentVariables($_))) -eq (& $norm $installDir) })) {
      [Environment]::SetEnvironmentVariable("Path", (($entries + $installDir) -join ";"), "User")
      Write-Host "Added $installDir to your PATH. New terminals will find wain."
    }
    if (-not ($env:Path -split ";" | Where-Object { $_ -and (& $norm $_) -eq (& $norm $installDir) })) {
      $env:Path = "$env:Path;$installDir"
    }
  }

  $version = $env:WAIN_VERSION
  if (-not $version -or $version -eq "latest") {
    Write-Host "Finding the latest wain release ($channel)..."
    try { $version = Resolve-Version } catch { $version = $null }
    # No falling back to an older pin: an unreachable API quietly installing
    # something ancient is the failure this refuses.
    if (-not $version) {
      throw "could not find a wain release at $base. Set WAIN_VERSION to a release tag, like cli-v0.21.0, and re-run."
    }
    Write-Host "Latest is $version."

    # An explicit WAIN_VERSION stays a forced install of exactly that tag.
    # "Not newer" rather than "the same", so leaving beta never downgrades.
    $current = $env:WAIN_CURRENT_VERSION
    if ($current -and -not (Test-Newer $version $current)) {
      if ($version -eq $current) { Write-Host "wain $version is already installed." }
      else { Write-Host "wain $current is newer than $version; keeping it." }
      if (Test-Path (Join-Path $installDir "wain.exe")) { Install-Skill }
      Add-ToPath
      return
    }
  }

  $archive = "wain-$target.zip"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("wain-install-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force $tmp | Out-Null
  try {
    Write-Host "Downloading wain ($target)..."
    # The archive and its checksum from one host: R2, then GitHub.
    $got = $false
    foreach ($from in $base, $github) {
      $url = "$from/$version/$archive"
      try {
        Invoke-WebRequest -UseBasicParsing $url -OutFile (Join-Path $tmp $archive)
        Invoke-WebRequest -UseBasicParsing "$url.sha256" -OutFile (Join-Path $tmp "$archive.sha256")
        $got = $true
        break
      } catch {}
    }
    if (-not $got) { throw "could not download $version/$archive from $base. Releases before Windows builds shipped have none; set WAIN_VERSION to a newer tag." }

    # Before unpacking: everything after treats the archive as trusted, and the
    # last step runs a binary out of it. A checksum published beside the
    # archive catches a truncated download or a bad mirror; it is not a
    # signature, as install.sh says.
    $expected = ((Get-Content (Join-Path $tmp "$archive.sha256") -Raw) -split '\s+')[0].ToLowerInvariant()
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $archive)).Hash.ToLowerInvariant()
    if (-not $expected) { throw "the published checksum was empty; refusing to install." }
    if ($expected -ne $actual) { throw "checksum mismatch, refusing to install.`n    expected $expected`n    got      $actual" }
    Write-Host "Checksum verified."

    # .NET's unzip rather than Expand-Archive, whose progress bar Windows
    # PowerShell 5.1 draws over the output whatever $ProgressPreference says.
    $unpacked = Join-Path $tmp "unpacked"
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $tmp $archive), $unpacked)
    if (-not (Test-Path (Join-Path $unpacked "wain.exe"))) { throw "the archive did not contain wain.exe" }

    New-Item -ItemType Directory -Force $installDir | Out-Null
    # Whether *this* archive is a server release, as install.sh asks it.
    $server = Test-Path (Join-Path $unpacked "wain-serve.exe")
    foreach ($bin in "wain.exe", "wain-serve.exe") {
      $from = Join-Path $unpacked $bin
      if (-not (Test-Path $from)) { continue }
      $to = Join-Path $installDir $bin
      # Windows will not overwrite a running exe, and `wain update` runs from
      # the one being replaced, but it will rename one. The renamed copy goes
      # once nothing runs it, here on a later install.
      Get-ChildItem $installDir -Filter "$bin.old-*" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
      if (Test-Path $to) { Rename-Item $to ("$bin.old-" + [guid]::NewGuid().ToString("N").Substring(0, 8)) }
      Move-Item $from $to
      Write-Host "Installed $to"
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }

  Install-Skill
  Add-ToPath

  # The app records its own exe here on launch (cli.rs), as on Linux; a
  # `WAIN_HOME` of its own is a server apart from the app.
  $record = Join-Path $HOME ".local\share\wain\appimage"
  $appHere = (-not $env:WAIN_HOME) -and (Test-Path $record) -and (Test-Path ((Get-Content $record -Raw).Trim()))

  # Away from the app `wain` is only useful as a server, so a first install
  # goes on to set one up.
  if ($server -and -not $env:WAIN_UPDATING -and -not $appHere) {
    Write-Host ""
    & (Join-Path $installDir "wain.exe") setup
    return
  }
  Write-Host ""
  Write-Host "Done. Run 'wain --help' to get started, with the Wain app running."
}

Install-Wain
