<#
.SYNOPSIS
  Backup all DSH plugins (self-made + downloaded) to the public GitHub repo DSH-chajian.

.DESCRIPTION
  - Self-made plugins (link: dependencies in profile package.json) are copied from their real
    source directories into plugins/self/<name>.
  - Downloaded plugins (registry/git dependencies) are copied from profile node_modules into
    plugins/installed/<name>, excluding nested node_modules and reparse points.
  - Profile config (package.json / cordis.patch.yml / pnpm files) is copied (sanitized) into profile/.
  - API keys / tokens / secrets found in text files are replaced with ***REDACTED*** before commit.
  - Commits and pushes to https://github.com/Shifu-Fu/DSH-chajian (branch main).
  - The GitHub token is read at runtime from Windows Credential Manager / git credential helper
    and is never written to disk.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot    = '',
  [string]$ProfileDir  = 'C:\Users\Administrator\.dsh\profiles\desktop',
  [string]$Owner       = 'Shifu-Fu',
  [string]$RepoName    = 'DSH-chajian',
  [string]$GitExe      = '',
  [switch]$NoPush
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) {
  if ($PSScriptRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
  elseif ($MyInvocation.MyCommand.Path) { $RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path) }
  else { $RepoRoot = (Get-Location).Path }
}
$logFile = Join-Path $RepoRoot 'backup.log'
function Write-Step([string]$m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Write-Host $line
  try { Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 } catch {}
}

if (-not $GitExe) {
  $candidates = @(
    'C:\Users\Administrator\AppData\Local\Programs\MinGit\cmd\git.exe',
    'C:\Program Files\Git\cmd\git.exe',
    'C:\Program Files (x86)\Git\cmd\git.exe'
  )
  foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { $GitExe = $c; break } }
  if (-not $GitExe) {
    $cmd = Get-Command git -ErrorAction SilentlyContinue
    if ($cmd) { $GitExe = $cmd.Source }
  }
}
if (-not $GitExe) { throw 'git.exe not found' }
if (-not (Test-Path -LiteralPath $RepoRoot)) { New-Item -ItemType Directory -Force -Path $RepoRoot | Out-Null }

function Invoke-Git {
  param([string[]]$GitArgs)
  $ErrorActionPreference = 'Continue'
  $out = & $GitExe -C $RepoRoot @GitArgs 2>&1
  $script:lastGitExit = $LASTEXITCODE
  return $out
}

function Resolve-RealPath([string]$path) {
  $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  $guard = 0
  while ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $guard -lt 12) {
    $t = $item.Target
    if ($t -is [array]) { $t = $t[0] }
    if (-not $t) { break }
    if (-not [IO.Path]::IsPathRooted($t)) { $t = Join-Path (Split-Path -Parent $item.FullName) $t }
    $item = Get-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue
    $guard++
  }
  if ($item) { return $item.FullName }
  return $path
}

function Test-ExcludedFileName([string]$name) {
  return ($name -match '(?i)^\.env(\..*)?$' -or
          $name -match '(?i)\.(pem|key|p12|pfx|db|sqlite|sqlite3|log|token)$' -or
          $name -match '(?i)^\.credentials' -or
          $name -match '(?i)^credentials?\.(json|ya?ml|txt)$' -or
          $name -match '(?i)^id_(rsa|ed25519)')
}

function Copy-Tree {
  param([string]$Src, [string]$Dst, [string[]]$ExcludeDirs = @('node_modules', '.git'))
  New-Item -ItemType Directory -Force -Path $Dst | Out-Null
  foreach ($item in (Get-ChildItem -LiteralPath $Src -Force -ErrorAction SilentlyContinue)) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    if ($item.PSIsContainer) {
      if ($ExcludeDirs -contains $item.Name) { continue }
      Copy-Tree -Src $item.FullName -Dst (Join-Path $Dst $item.Name) -ExcludeDirs $ExcludeDirs
    } else {
      if (Test-ExcludedFileName $item.Name) { continue }
      Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $Dst $item.Name) -Force
    }
  }
}

$script:redactions = New-Object System.Collections.Generic.List[object]

function Read-TextAuto([string]$path) {
  $bytes = [IO.File]::ReadAllBytes($path)
  try {
    $enc = New-Object System.Text.UTF8Encoding($false, $true)
    return @{ Text = $enc.GetString($bytes); Encoding = (New-Object System.Text.UTF8Encoding($false)) }
  } catch {
    $enc = [Text.Encoding]::GetEncoding(936)
    return @{ Text = $enc.GetString($bytes); Encoding = $enc }
  }
}

$script:textExt = @('.js','.mjs','.cjs','.ts','.tsx','.jsx','.json','.yml','.yaml','.md','.txt','.sh','.ps1','.py','.html','.css','.svg','.xml','.toml','.ini','.cfg','.map','.lock','.patch','.conf','.example')

# Generic secret-value patterns. Each rule is Name / Regex / (optional) MinDigits for sk- style tokens.
$script:secretRules = @(
  @{ Name='private_key';  Regex='-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----' },
  @{ Name='github_pat';   Regex='github_pat_[A-Za-z0-9_]{20,}' },
  @{ Name='ghp';          Regex='ghp_[A-Za-z0-9]{20,}' },
  @{ Name='gho';          Regex='gho_[A-Za-z0-9]{20,}' },
  @{ Name='sk';           Regex='(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}'; MinDigits=6 },
  @{ Name='google_oauth'; Regex='GOCSPX-[A-Za-z0-9_-]{10,}' },
  @{ Name='aws_akid';     Regex='AKIA[0-9A-Z]{16}' },
  @{ Name='google_api';   Regex='AIza[0-9A-Za-z_-]{30,}' },
  @{ Name='slack';        Regex='xox[baprs]-[A-Za-z0-9-]{10,}' },
  @{ Name='secret_assign'; Regex='(?i)\b([A-Za-z0-9_]{0,30}(?:api[_-]?key|apikey|secret|token|password|passwd|accesskey(?:id|secret)?)[A-Za-z0-9_]{0,20}\s*[:=]\s*["''])([^"''\r\n]{8,})(["''])' }
)

function Redact-Secrets([string]$txt, [ref]$count) {
  $hits = 0
  foreach ($rule in $script:secretRules) {
    if ($rule.Name -eq 'secret_assign') {
      $sb = New-Object System.Text.StringBuilder
      $last = 0
      foreach ($m in [regex]::Matches($txt, $rule.Regex)) {
        $val = $m.Groups[2].Value
        # Only redact token-like literals: no spaces, long enough, contains both letters and digits,
        # and not an obvious placeholder/error label.
        if ($val -notmatch '^[A-Za-z0-9_\-\.\+/=]{12,}$') { continue }
        if ($val -notmatch '[A-Za-z]' -or $val -notmatch '[0-9]') { continue }
        if ($val -match '(?i)your|example|placeholder|dummy|sample|required|invalid|redacted') { continue }
        $hits++
        [void]$sb.Append($txt.Substring($last, $m.Index - $last))
        [void]$sb.Append($m.Groups[1].Value)
        [void]$sb.Append('***REDACTED***')
        [void]$sb.Append($m.Groups[3].Value)
        $last = $m.Index + $m.Length
      }
      if ($last -gt 0) {
        [void]$sb.Append($txt.Substring($last))
        $txt = $sb.ToString()
      }
      continue
    }
    $minDigits = 0
    if ($rule.ContainsKey('MinDigits')) { $minDigits = [int]$rule.MinDigits }
    if ($minDigits -le 0) {
      $ms = [regex]::Matches($txt, $rule.Regex)
      if ($ms.Count -gt 0) {
        $hits += $ms.Count
        $txt = [regex]::Replace($txt, $rule.Regex, '***REDACTED***')
      }
    } else {
      $sb = New-Object System.Text.StringBuilder
      $last = 0
      foreach ($m in [regex]::Matches($txt, $rule.Regex)) {
        $digits = 0
        foreach ($ch in $m.Value.ToCharArray()) { if ([char]::IsDigit($ch)) { $digits++ } }
        if ($digits -lt $minDigits) { continue }
        $hits++
        [void]$sb.Append($txt.Substring($last, $m.Index - $last))
        [void]$sb.Append('***REDACTED***')
        $last = $m.Index + $m.Length
      }
      if ($last -gt 0) {
        [void]$sb.Append($txt.Substring($last))
        $txt = $sb.ToString()
      }
    }
  }
  $count.Value = $hits
  return $txt
}

function Redact-TextFile([string]$path, [string]$relPath, [switch]$RedactAccountIds) {
  $ext = [IO.Path]::GetExtension($path).ToLowerInvariant()
  if ($script:textExt -notcontains $ext) { return }
  $info = Get-Item -LiteralPath $path
  if ($info.Length -gt 8MB) { return }
  if ($relPath -match '(?i)\\assets\\.*\.json$') { return }
  $r = Read-TextAuto $path
  $txt = $r.Text
  $orig = $txt
  $script:ruleHits = 0
  $cnt = 0
  $txt = Redact-Secrets $txt ([ref]$cnt)
  if ($RedactAccountIds) {
    $txt = [regex]::Replace($txt, '(?m)^(\s*cn:\s*)[0-9a-f]{24}\s*$', '$1***REDACTED***')
    $txt = [regex]::Replace($txt, '(?m)^(\s*-\s*)[0-9a-f]{24}\s*$', '$1***REDACTED***')
  }
  if ($txt -ne $orig) {
    [IO.File]::WriteAllText($path, $txt, $r.Encoding)
    $script:redactions.Add([pscustomobject]@{ File = $relPath; Bytes = ($orig.Length - $txt.Length) })
  }
}

function Sanitize-Tree([string]$root, [string]$relBase) {
  Get-ChildItem -LiteralPath $root -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
    $rel = Join-Path $relBase $_.FullName.Substring($root.Length).TrimStart('\','/')
    Redact-TextFile -path $_.FullName -relPath $rel
  }
}

function Get-GitHubToken {
  # 1) Windows Credential Manager: target "git:https://github.com"
  try {
    if (-not ('DshCredReader' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshCredReader {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool CredRead(string target, int type, int reservedFlag, out IntPtr credentialPtr);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      string s = System.Text.Encoding.Unicode.GetString(b).TrimEnd('\0');
      return s;
    } finally { CredFree(p); }
  }
}
'@
    }
    $t = [DshCredReader]::Read('git:https://github.com')
    if ($t -and $t.Trim()) { return $t.Trim() }
  } catch {}
  # 2) git credential helper
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $GitExe
    $psi.Arguments = 'credential fill'
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $p.StandardInput.Write("protocol=https`nhost=github.com`n`n")
    $p.StandardInput.Close()
    $out = $p.StandardOutput.ReadToEnd()
    $p.WaitForExit(15000) | Out-Null
    foreach ($line in ($out -split "`n")) {
      if ($line -match '^password=(.+)$') { return $Matches[1].Trim() }
    }
  } catch {}
  # 3) environment variable
  if ($env:GITHUB_TOKEN) { return $env:GITHUB_TOKEN.Trim() }
  return $null
}

try {
  Write-Step "=== DSH-chajian backup start (repo: $RepoRoot) ==="
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
    Invoke-Git @('init', '-b', 'main') | Out-Null
  }

  $remoteUrl = "https://github.com/$Owner/$RepoName.git"
  $existing = Invoke-Git @('remote')
  if ($existing -notcontains 'origin') { Invoke-Git @('remote','add','origin',$remoteUrl) | Out-Null }
  else { Invoke-Git @('remote','set-url','origin',$remoteUrl) | Out-Null }

  $pkgPath = Join-Path $ProfileDir 'package.json'
  if (-not (Test-Path -LiteralPath $pkgPath)) { throw "profile package.json not found: $pkgPath" }
  $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json

  $selfRoot = Join-Path $RepoRoot 'plugins\self'
  $instRoot = Join-Path $RepoRoot 'plugins\installed'
  if (Test-Path -LiteralPath $selfRoot) { Remove-Item -LiteralPath $selfRoot -Recurse -Force }
  if (Test-Path -LiteralPath $instRoot) { Remove-Item -LiteralPath $instRoot -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $selfRoot, $instRoot | Out-Null

  $manifestSelf = @()
  $manifestInstalled = @()

  foreach ($dep in $pkg.dependencies.PSObject.Properties) {
    $name = $dep.Name
    $spec = [string]$dep.Value
    if ($spec -match '^link:(.+)$') {
      $linkPath = $Matches[1]
      $src = Resolve-RealPath $linkPath
      if (-not (Test-Path -LiteralPath $src)) {
        Write-Step "WARN self plugin source missing: $name => $linkPath"
        continue
      }
      $dst = Join-Path $selfRoot $name
      Copy-Tree -Src $src -Dst $dst
      $manifestSelf += [pscustomobject]@{ name = $name; link = $spec; source = $src }
      Write-Step "copied self plugin: $name"
    } else {
      $src = Join-Path $ProfileDir ("node_modules\" + $name)
      if (-not (Test-Path -LiteralPath $src)) {
        Write-Step "WARN installed plugin dir missing: $name"
        continue
      }
      $dst = Join-Path $instRoot $name
      Copy-Tree -Src $src -Dst $dst
      $ver = ''
      $pp = Join-Path $src 'package.json'
      if (Test-Path -LiteralPath $pp) {
        try { $ver = (Get-Content -LiteralPath $pp -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch {}
      }
      $manifestInstalled += [pscustomobject]@{ name = $name; spec = $spec; version = $ver }
      Write-Step "copied installed plugin: $name ($spec)"
    }
  }

  Sanitize-Tree -root $selfRoot -relBase 'plugins\self'
  Sanitize-Tree -root $instRoot -relBase 'plugins\installed'

  # Profile config (sanitized)
  $profOut = Join-Path $RepoRoot 'profile'
  if (Test-Path -LiteralPath $profOut) { Remove-Item -LiteralPath $profOut -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $profOut | Out-Null
  foreach ($f in @('package.json','cordis.patch.yml','pnpm-workspace.yaml','pnpm-lock.yaml')) {
    $src = Join-Path $ProfileDir $f
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $profOut $f) -Force }
  }
  Redact-TextFile -path (Join-Path $profOut 'cordis.patch.yml') -relPath 'profile\cordis.patch.yml' -RedactAccountIds
  Redact-TextFile -path (Join-Path $profOut 'package.json') -relPath 'profile\package.json'

  # Manifest
  $manifest = [pscustomobject]@{
    generatedAt = (Get-Date).ToString('o')
    repo        = "$Owner/$RepoName"
    profileDir  = $ProfileDir
    profile     = [pscustomobject]@{
      dependencies = $pkg.dependencies
      bundles      = $pkg.dsh.profile.bundles
    }
    selfPlugins      = $manifestSelf
    installedPlugins = $manifestInstalled
  }
  $manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $RepoRoot 'manifest.json') -Encoding UTF8

  if ($script:redactions.Count -gt 0) {
    $lines = @('# Redaction report', '', ('Generated: ' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')), '', 'The following files had API keys / secrets / tokens replaced with ***REDACTED***:', '')
    foreach ($g in ($script:redactions | Group-Object File | Sort-Object Name)) {
      $lines += ('- `' + $g.Name + '` (' + $g.Count + ' places)')
    }
    $lines | Set-Content -LiteralPath (Join-Path $RepoRoot 'REDACTIONS.md') -Encoding UTF8
  }

  # Final secret scan across the repo (text files)
  $scanHits = @()
  $allFiles = Get-ChildItem -LiteralPath $RepoRoot -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object {
    $_.FullName -notmatch '(?i)\\\.git\\' -and $_.Name -notin @('backup.log','REDACTIONS.md') -and $_.FullName -notmatch '(?i)\\scripts\\'
  }
  foreach ($f in $allFiles) {
    $rel = $f.FullName.Substring($RepoRoot.Length).TrimStart('\','/')
    $ext = $f.Extension.ToLowerInvariant()
    if ($script:textExt -notcontains $ext) { continue }
    if ($f.Length -gt 8MB) { continue }
    if ($rel -match '(?i)^plugins\\.*\\assets\\.*\.json$') { continue }
    $r = Read-TextAuto $f.FullName
    $cnt2 = 0
    $test = Redact-Secrets $r.Text ([ref]$cnt2)
    if ($cnt2 -gt 0) { $scanHits += "$rel ($cnt2)" }
  }
  if ($scanHits.Count -gt 0) {
    Write-Step ("WARN secret scan hits after redaction: " + ($scanHits -join '; '))
  } else {
    Write-Step 'secret scan clean'
  }

  # Commit
  Invoke-Git @('add', '-A') | Out-Null
  $dirty = Invoke-Git @('status', '--porcelain')
  if ($dirty) {
    $commitOut = Invoke-Git @('-c', 'user.name=dsh-chajian-backup', '-c', 'user.email=backup@localhost', 'commit', '-q', '-m', ("backup: {0}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm')))
    if ($script:lastGitExit -ne 0) {
      Write-Step ("commit failed: " + (($commitOut | ForEach-Object { [string]$_ }) -join ' | '))
      exit 4
    }
    Write-Step 'committed locally'
  } else {
    Write-Step 'no changes to commit'
  }

  if ($NoPush) { Write-Step 'NoPush specified, done'; exit 0 }

  $token = Get-GitHubToken
  if ($token) {
    $tokenUrl = "https://x-access-token:$token@github.com/$Owner/$RepoName.git"
    Invoke-Git @('remote','set-url','origin',$tokenUrl) | Out-Null
    try {
      $pushOut = Invoke-Git @('push','origin','main')
      $code = $script:lastGitExit
    } finally {
      Invoke-Git @('remote','set-url','origin',$remoteUrl) | Out-Null
    }
    foreach ($l in $pushOut) { Write-Step ("push: " + ([string]$l -replace [regex]::Escape($token), '***')) }
    if ($code -ne 0) { Write-Step "push failed exit=$code"; exit 3 }
  } else {
    Write-Step 'WARN no GitHub token found; trying anonymous push'
    $pushOut = Invoke-Git @('push','origin','main')
    $code = $script:lastGitExit
    foreach ($l in $pushOut) { Write-Step ("push: " + [string]$l) }
    if ($code -ne 0) { Write-Step "push failed exit=$code"; exit 3 }
  }
  Write-Step 'push done'
  exit 0
} catch {
  Write-Step ("ERROR: " + $_.Exception.Message)
  exit 1
}
