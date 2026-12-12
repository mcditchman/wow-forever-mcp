# WoW Forever prices: a tray icon that collects auction house prices while it runs (Windows only).
# Started by `npm run tray`, `npm run schedule`, or the Startup-folder shortcut. All logic with any
# risk lives in Node (dist/collect.js --tray, dist/maintenance.js); this script is the icon and menu.
# The file stays ASCII: Windows PowerShell 5.1 reads BOM-less scripts in the ANSI code page.
param(
  [string]$Node = 'node',
  [Parameter(Mandatory = $true)][string]$Root
)

Add-Type -AssemblyName System.Windows.Forms, System.Drawing

# One tray per user session.
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\WoWForeverTray', [ref]$created)
if (-not $created) { exit 0 }
# `npm run unschedule` sets this to ask the tray to quit.
$quitEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\WoWForeverTrayQuit')

$Title = 'WoW Forever prices'
$Dot = [char]0x00B7
$Ellipsis = [char]0x2026
$envPath = Join-Path $Root '.env'
$logPath = Join-Path $Root '.cache\collect.log'
$appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
$shortcut = Join-Path $appData 'Microsoft\Windows\Start Menu\Programs\Startup\WoW Forever prices.lnk'

$script:proc = $null
$script:procKind = 'collect'
$script:outTask = $null
$script:errTask = $null
$script:uninstalling = $false
$script:noticeShown = $false
$script:newest = $null # local time of the newest snapshot, for the menu's hourly hint
$script:minutes = 15
$script:wowDir = 'C:\Program Files (x86)\World of Warcraft'
$script:gamePendingAt = $null # set when WoW saved the addon's file; the poll timer imports 2 s later
$script:gameWatcher = $null
$script:gameNoticeLogged = $false
$script:settings = @{ AH_POLL_MINUTES = '15'; AH_HOUSES = 'auto' }

function Write-TrayLog([string]$Message) {
  try {
    $dir = Split-Path $logPath
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $line = '{0} [tray] {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'), $Message
    [System.IO.File]::AppendAllText($logPath, $line + "`n")
  } catch { }
}

function Show-Message([string]$Text, [string]$Buttons = 'OK', [string]$Kind = 'Information') {
  [System.Windows.Forms.MessageBox]::Show($Text, $Title, $Buttons, $Kind)
}

function Quote-Arg([string]$a) {
  if ($a -match '[\s"]') { '"' + ($a -replace '"', '\"') + '"' } else { $a }
}

function New-NodeStartInfo([string[]]$ArgList) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Node
  $psi.Arguments = ((@('--disable-warning=ExperimentalWarning') + $ArgList) | ForEach-Object { Quote-Arg $_ }) -join ' '
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi
}

# Runs a short Node command and waits for it (settings, startup, uninstall).
function Invoke-Node([string[]]$ArgList) {
  try {
    $p = [System.Diagnostics.Process]::Start((New-NodeStartInfo $ArgList))
    $err = $p.StandardError.ReadToEndAsync()
    $out = $p.StandardOutput.ReadToEnd()
    $p.WaitForExit()
    [pscustomobject]@{ Code = $p.ExitCode; Out = $out; Err = $err.Result }
  } catch {
    [pscustomobject]@{ Code = -1; Out = ''; Err = "could not start node ($Node): $($_.Exception.Message)" }
  }
}

function To-LocalTime($v) {
  if ($null -eq $v -or $v -eq '') { return $null }
  if ($v -is [datetime]) { return $v.ToLocalTime() }
  [DateTimeOffset]::Parse([string]$v).LocalDateTime
}

function Shorten([string]$s, [int]$max) {
  if ($null -eq $s) { return '' }
  $s = ($s -replace '\s+', ' ').Trim()
  if ($s.Length -le $max) { $s } else { $s.Substring(0, $max - 1) + $Ellipsis }
}

# The coin; with -SpinAngle, a blue arc at that angle around it (frames of the "updating" animation).
function New-TrayIcon([int]$SpinAngle = -1) {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)
  $gold = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 222, 170, 45))
  $rim = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 120, 78, 10)), 2.5
  $g.FillEllipse($gold, 3, 3, 26, 26)
  $g.DrawEllipse($rim, 3, 3, 26, 26)
  $font = New-Object System.Drawing.Font 'Segoe UI', 17, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $ink = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 95, 60, 5))
  $g.DrawString('g', $font, $ink, (New-Object System.Drawing.RectangleF 0, -1, 32, 32), $sf)
  if ($SpinAngle -ge 0) {
    $arc = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 30, 144, 255)), 4.5
    $arc.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $arc.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawArc($arc, 2.5, 2.5, 27, 27, $SpinAngle, 120)
  }
  $g.Dispose()
  [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

# ---- UI ----

[System.Windows.Forms.Application]::EnableVisualStyles()
$icon = New-Object System.Windows.Forms.NotifyIcon
$idleIcon = New-TrayIcon
$spinFrames = @(0..7 | ForEach-Object { New-TrayIcon -SpinAngle ($_ * 45) })
$icon.Icon = $idleIcon

# While an update runs, the arc spins around the coin.
$script:frame = 0
$spinTimer = New-Object System.Windows.Forms.Timer
$spinTimer.Interval = 120
$spinTimer.add_Tick({
    $script:frame = ($script:frame + 1) % $spinFrames.Count
    $icon.Icon = $spinFrames[$script:frame]
  })

function Start-Spinner { $script:frame = 0; $icon.Icon = $spinFrames[0]; $spinTimer.Start() }
function Stop-Spinner { $spinTimer.Stop(); $icon.Icon = $idleIcon }
$menu = New-Object System.Windows.Forms.ContextMenuStrip

function Add-Item($parent, [string]$text, [scriptblock]$onClick) {
  $it = New-Object System.Windows.Forms.ToolStripMenuItem $text
  if ($onClick) { $it.add_Click($onClick) }
  if ($parent -is [System.Windows.Forms.ContextMenuStrip]) { [void]$parent.Items.Add($it) } else { [void]$parent.DropDownItems.Add($it) }
  $it
}

$statusItem = Add-Item $menu "Starting$Ellipsis" $null
$statusItem.Enabled = $false
$hintItem = Add-Item $menu 'Blizzard publishes new prices about once an hour' $null
$hintItem.Enabled = $false
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$updateItem = Add-Item $menu 'Update now' { Start-Collect 'manual' }
$settingsItem = Add-Item $menu 'Settings' $null
$intervalMenu = Add-Item $settingsItem 'Update every' $null
$housesMenu = Add-Item $settingsItem 'Auction houses' $null
$startupItem = Add-Item $settingsItem 'Start with Windows' { Toggle-Startup }
[void]$settingsItem.DropDownItems.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void](Add-Item $settingsItem "Edit settings file$Ellipsis" { Start-Process notepad.exe -ArgumentList ('"' + $envPath + '"') })
[void](Add-Item $menu 'Open log' {
    if (Test-Path -LiteralPath $logPath) { Start-Process notepad.exe -ArgumentList ('"' + $logPath + '"') }
    else { [void](Show-Message 'There is no log yet: it appears after the first update.') }
  })
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void](Add-Item $menu "Uninstall$Ellipsis" { Invoke-Uninstall })
[void](Add-Item $menu 'Quit' { Quit-Tray })

function Set-Status([string]$text) {
  $statusItem.Text = $text
  $icon.Text = Shorten "$Title`n$text" 63 # NotifyIcon.Text must stay under 64 characters
}

function Fill-Choices($parent, [string]$key, [string[]]$choices, [string]$current, [scriptblock]$label) {
  $parent.DropDownItems.Clear()
  $found = $false
  foreach ($c in $choices) {
    $it = New-Object System.Windows.Forms.ToolStripMenuItem (& $label $c)
    $it.Tag = @{ Key = $key; Value = $c }
    if ($c -eq $current) { $it.Checked = $true; $found = $true }
    $it.add_Click({ param($s, $e) Set-Setting $s.Tag.Key $s.Tag.Value })
    [void]$parent.DropDownItems.Add($it)
  }
  if (-not $found) {
    $it = New-Object System.Windows.Forms.ToolStripMenuItem ("{0} (from settings file)" -f (& $label $current))
    $it.Checked = $true
    [void]$parent.DropDownItems.Add($it)
  }
}

# Blizzard publishes a snapshot about once an hour; say when the next one should appear.
function Update-Hint {
  $base = 'Blizzard publishes new prices about once an hour'
  if (-not $script:newest) { $hintItem.Text = $base; return }
  $next = $script:newest.AddHours(1)
  if ($next -gt (Get-Date)) { $hintItem.Text = "$base; next expected around $($next.ToString('t'))" }
  else { $hintItem.Text = "$base; the next is due any minute" }
}

$menu.add_Opening({
    Update-Hint
    Fill-Choices $intervalMenu 'AH_POLL_MINUTES' @('5', '15', '30', '60') $script:settings.AH_POLL_MINUTES { param($v) "$v min" }
    Fill-Choices $housesMenu 'AH_HOUSES' @('auto', 'all') $script:settings.AH_HOUSES.ToLower() {
      param($v) switch ($v) { 'auto' { 'Auto (your faction)' } 'all' { 'All' } default { $v } }
    }
    $startupItem.Checked = Test-Path -LiteralPath $shortcut
    $updateItem.Enabled = ($null -eq $script:proc)
  })

$icon.ContextMenuStrip = $menu
# Left click opens the same menu as right click.
$icon.add_MouseClick({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
      $m = [System.Windows.Forms.NotifyIcon].GetMethod('ShowContextMenu', [System.Reflection.BindingFlags]'Instance,NonPublic')
      if ($m) { [void]$m.Invoke($icon, $null) }
    }
  })

# ---- settings ----

function Refresh-Settings {
  $r = Invoke-Node @('dist\maintenance.js', 'settings')
  if ($r.Code -ne 0) { Write-TrayLog "could not read settings: $(Shorten $r.Err 200)"; return }
  try {
    $j = $r.Out.Trim() | ConvertFrom-Json
    $script:settings = @{ AH_POLL_MINUTES = [string]$j.AH_POLL_MINUTES; AH_HOUSES = [string]$j.AH_HOUSES }
    if ($j.WOW_DIR -and [string]$j.WOW_DIR -ne $script:wowDir) { $script:wowDir = [string]$j.WOW_DIR; $script:gameNoticeLogged = $false; Stop-GameWatcher }
  } catch { Write-TrayLog "could not parse settings: $($_.Exception.Message)"; return }
  if (-not $script:gameWatcher) { Start-GameWatcher } # also retries when the WoW folder appears later
  $m = 15
  if (-not [int]::TryParse($script:settings.AH_POLL_MINUTES, [ref]$m) -or $m -lt 1 -or $m -gt 1440) { $m = 15 }
  if ($m -ne $script:minutes) {
    $script:minutes = $m
    $collectTimer.Interval = $m * 60000 # restarts the countdown
  }
}

function Set-Setting([string]$key, [string]$value) {
  $r = Invoke-Node @('dist\maintenance.js', 'set', $key, $value)
  if ($r.Code -ne 0) { [void](Show-Message "Couldn't change the setting:`n$(($r.Err).Trim())" 'OK' 'Warning'); return }
  Refresh-Settings
  if (-not $script:noticeShown) {
    $script:noticeShown = $true
    $icon.ShowBalloonTip(6000, $Title, 'Saved. Claude picks this up the next time it starts the server.', [System.Windows.Forms.ToolTipIcon]::Info)
  }
}

function Toggle-Startup {
  $want = if (Test-Path -LiteralPath $shortcut) { 'off' } else { 'on' }
  $r = Invoke-Node @('dist\maintenance.js', 'startup', $want)
  if ($r.Code -ne 0) { [void](Show-Message "Couldn't change Start with Windows:`n$(($r.Err).Trim())" 'OK' 'Warning') }
}

# ---- collecting ----

$collectTimer = New-Object System.Windows.Forms.Timer
$collectTimer.Interval = $script:minutes * 60000
$collectTimer.add_Tick({ Start-Collect 'scheduled' })

# $Reason: manual (Update now), scheduled (the timer) or startup; it goes in the log.
function Start-Collect([string]$Reason) {
  if ($script:uninstalling) { return }
  if ($script:proc) { if ($Reason -eq 'manual') { Write-TrayLog 'update requested while one is already running; ignored' }; return }
  Refresh-Settings
  try {
    $script:procKind = if ($Reason -eq 'game') { 'game' } else { 'collect' }
    $collectArgs = if ($Reason -eq 'game') { @('dist\collect.js', '--import-game') } else { @('dist\collect.js', '--tray') }
    $script:proc = [System.Diagnostics.Process]::Start((New-NodeStartInfo $collectArgs))
    $script:outTask = $script:proc.StandardOutput.ReadToEndAsync()
    $script:errTask = $script:proc.StandardError.ReadToEndAsync()
    if ($Reason -ne 'game') { Set-Status "Updating$Ellipsis" }
    Start-Spinner
    if ($Reason -ne 'game') { Write-TrayLog "update started ($Reason)" }
  } catch {
    $script:proc = $null
    Set-Status ("Last check failed {0}: could not start node" -f (Get-Date).ToString('t'))
    Write-TrayLog "update failed: could not start the collector ($Reason): $($_.Exception.Message)"
  }
}

function Finish-Collect {
  $p = $script:proc
  $script:proc = $null
  Stop-Spinner
  $code = $p.ExitCode
  $out = $script:outTask.Result
  $err = $script:errTask.Result
  if ($err -and $err.Trim()) { Write-TrayLog "collector stderr: $(Shorten $err 500)" }
  $line = ($out -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 1)
  $s = $null
  if ($line) { try { $s = $line | ConvertFrom-Json } catch { $s = $null } }
  if ($script:procKind -eq 'game') {
    if ($code -ne 0 -or -not $s -or $null -eq $s.imported) { Write-TrayLog "in-game import failed: the importer exited with code $code" }
    else {
      foreach ($i in @($s.imported)) {
        $n = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:N0}', [int64]$i.auctions)
        Write-TrayLog ("Imported in-game scan $Dot {0} ({1}) $Dot {2} auctions $Dot {3} min old" -f $i.faction, $i.house, $n, $i.ageMin)
      }
      # An older collect.js prints no captures: @($null) would log one empty line.
      if ($null -ne $s.captures) {
        foreach ($c in @($s.captures)) {
          $n = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:N0}', [int64]$c.items)
          $msg = "Imported in-game cheapest prices $Dot {0} ({1}) $Dot {2} items" -f $c.faction, $c.house, $n
          if ([int]$c.gearNotMatched -gt 0) {
            $a = [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0:N0}', [int64]$c.gearNotMatched)
            $msg += " $Dot $a gear versions not matched"
          }
          $msg += " $Dot {0} min old" -f $c.ageMin
          if ($c.partial) { $msg += ' (partial)' }
          Write-TrayLog $msg
        }
      }
      # An older collect.js prints no sales record.
      if ($null -ne $s.sales) {
        if ([int]$s.sales.posts -gt 0 -or [int]$s.sales.mail -gt 0) {
          Write-TrayLog ("Imported sales record $Dot {0} posts $Dot {1} mail" -f $s.sales.posts, $s.sales.mail)
        }
      }
      # An older collect.js prints no bags and bank.
      if ($null -ne $s.inventory -and [int]$s.inventory -gt 0) {
        Write-TrayLog ("Imported bags and bank $Dot {0} snapshots" -f $s.inventory)
      }
    }
    return
  }
  if ($s -and $s.finishedAt) {
    $at = (To-LocalTime $s.finishedAt).ToString('t')
    $counts = "{0} new, {1} unchanged, {2} errors" -f $s.new, $s.unchanged, $s.errors
    if ($s.errors -gt 0 -and ($s.new + $s.unchanged) -eq 0) {
      Set-Status ("Last check failed {0}: {1}" -f $at, (Shorten $s.error 60))
      Write-TrayLog "update failed: $counts ($(Shorten $s.error 200))"
    } else {
      $newest = To-LocalTime $s.newest
      $script:newest = $newest
      $next = if ($newest) { [DateTimeOffset]::Parse([string]$s.newest).AddHours(1).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ') } else { $null }
      $hint = if ($next) { "Blizzard publishes about once an hour; next expected around $next" } else { 'Blizzard publishes about once an hour' }
      $what = if ($s.new -gt 0) { 'new prices saved' } else { 'no new snapshot yet' }
      Write-TrayLog "update finished: $counts; $what ($hint), newest prices $(if ($s.newest) { $s.newest } else { 'none yet' })"
      $n = if ($newest) { $newest.ToString('t') } else { 'none yet' }
      Set-Status ("Last checked {0} {1} newest prices {2}" -f $at, $Dot, $n)
    }
  } else {
    Set-Status ("Last check failed {0}: collector exited {1}, see log" -f (Get-Date).ToString('t'), $code)
    Write-TrayLog "update failed: the collector exited with code $code and no summary"
  }
}

$pollTimer = New-Object System.Windows.Forms.Timer
$pollTimer.Interval = 1000
$pollTimer.add_Tick({
    if ($quitEvent.WaitOne(0)) { Quit-Tray; return }
    if ($script:proc -and $script:proc.HasExited) { Finish-Collect }
    # The watcher thread only sets the flag; everything else happens here on the UI thread.
    if (Receive-GameEvents) { $script:gamePendingAt = Get-Date }
    # A collect may be running; $script:gamePendingAt stays set and the import starts once it has finished.
    if ($script:gamePendingAt -and -not $script:proc -and ((Get-Date) - $script:gamePendingAt).TotalSeconds -ge 2) {
      $script:gamePendingAt = $null
      Start-Collect 'game'
    }
  })

# ---- in-game scans ----


# WoW rewrites the addon's SavedVariables file on /reload, logout and exit; importing then is how a scan reaches the database.
function Stop-GameWatcher {
  Get-EventSubscriber -ErrorAction SilentlyContinue | Where-Object { $_.SourceIdentifier -like 'WoWForeverSave*' } | Unregister-Event -ErrorAction SilentlyContinue
  Get-Event -ErrorAction SilentlyContinue | Where-Object { $_.SourceIdentifier -like 'WoWForeverSave*' } | Remove-Event -ErrorAction SilentlyContinue
  if ($script:gameWatcher) { try { $script:gameWatcher.EnableRaisingEvents = $false; $script:gameWatcher.Dispose() } catch { }; $script:gameWatcher = $null }
}

# Queued watcher events (no -Action: the event queue is thread-safe and nothing runs on the watcher's thread).
function Receive-GameEvents {
  $ev = @(Get-Event -ErrorAction SilentlyContinue | Where-Object { $_.SourceIdentifier -like 'WoWForeverSave*' })
  if ($ev.Count -eq 0) { return $false }
  $ev | Remove-Event -ErrorAction SilentlyContinue
  $true
}

function Start-GameWatcher {
  Stop-GameWatcher
  $dir = Join-Path $script:wowDir '_forever_\WTF\Account'
  if (-not (Test-Path -LiteralPath $dir)) {
    if (-not $script:gameNoticeLogged) { $script:gameNoticeLogged = $true; Write-TrayLog "in-game scans: no WoW saved-variables folder at $dir; set WOW_DIR" }
    return
  }
  try {
    $w = New-Object System.IO.FileSystemWatcher
    $w.Path = $dir
    $w.Filter = 'WoWForeverMCP.lua'
    $w.IncludeSubdirectories = $true
    $w.InternalBufferSize = 65536
    $w.NotifyFilter = [System.IO.NotifyFilters]'LastWrite, FileName, Size'
    foreach ($n in 'Changed', 'Created', 'Renamed', 'Error') {
      [void](Register-ObjectEvent -InputObject $w -EventName $n -SourceIdentifier "WoWForeverSave$n") # Error = buffer overflow: maybe changed
    }
    $w.EnableRaisingEvents = $true
    $script:gameWatcher = $w
    # A scan saved while the tray was not running (or before the watcher existed) is picked up now.
    $script:gamePendingAt = Get-Date
  } catch { Stop-GameWatcher; Write-TrayLog "in-game scans: could not watch ${dir}: $($_.Exception.Message)" }
}

function Stop-Collect([int]$waitMs) {
  if (-not $script:proc) { return }
  if (-not $script:proc.WaitForExit($waitMs)) {
    try { $script:proc.Kill() } catch { }
    [void]$script:proc.WaitForExit(5000)
  }
  $script:proc = $null
  Stop-Spinner
}

# ---- uninstall / quit ----

function Invoke-Uninstall {
  $script:uninstalling = $true
  $answer = Show-Message "Remove the WoW Forever tray app from this PC?`n`nIt stops collecting prices and no longer starts with Windows." 'YesNo' 'Question'
  if ($answer -ne 'Yes') { $script:uninstalling = $false; return }
  $menu.Enabled = $false
  $collectTimer.Stop()
  Set-Status "Uninstalling$Ellipsis"
  Stop-Collect 60000 # the database must not be open while it is deleted
  $del = Show-Message "Also delete the saved price history and cached data?`n$Root\.cache`n`nChoose No to keep it in case you come back." 'YesNo' 'Question'
  $cmd = @('dist\maintenance.js', 'uninstall')
  if ($del -eq 'Yes') { $cmd += '--delete-data' }
  $r = Invoke-Node $cmd
  $i = $r.Out.IndexOf('The WoW Forever tray app')
  $msg = if ($i -ge 0) { $r.Out.Substring($i).Trim() } else { $r.Out.Trim() }
  if ($r.Code -ne 0 -and $r.Err.Trim()) { $msg = "$msg`n`nSome steps failed:`n$(Shorten $r.Err 600)" }
  [void](Show-Message $msg 'OK' $(if ($r.Code -eq 0) { 'Information' } else { 'Warning' }))
  Quit-Tray
}

function Quit-Tray {
  Write-TrayLog 'tray quit'
  $collectTimer.Stop()
  $pollTimer.Stop()
  $spinTimer.Stop()
  Stop-GameWatcher
  if ($script:proc -and -not $script:proc.HasExited) { try { $script:proc.Kill() } catch { } }
  $icon.Visible = $false
  $icon.Dispose()
  try { $mutex.ReleaseMutex() } catch { }
  [System.Windows.Forms.Application]::Exit()
}

# ---- start ----

Refresh-Settings
$collectTimer.Interval = $script:minutes * 60000
Set-Status "Starting$Ellipsis"
$icon.Visible = $true
$pollTimer.Start()
$collectTimer.Start()
Write-TrayLog "tray started (every $($script:minutes) min)"
Start-Collect 'startup'
[System.Windows.Forms.Application]::Run()
