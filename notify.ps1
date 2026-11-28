<#
  Sends one Windows toast for the DeepSeek Harness app identity.

  The Host plugin spawns this script for every reminder it raises, so it must
  stay dependency-free and quiet: it prints nothing on success, and a failure
  reaches the plugin through the exit code and stderr.

  Every text parameter arrives base64-encoded UTF-8, so a title or body that
  contains quotes, spaces, or CJK characters cannot disturb the Windows command
  line that carries it.

  Windows PowerShell 5.1 is used on purpose: it projects the WinRT toast types
  directly, while PowerShell 7 needs an extra interop projection for them.
#>
param(
  [string]$AppId = '',
  [string]$Title = '',
  [string]$Body = '',
  [string]$Context = '',
  [string]$Tag = '',
  [string]$Launch = '',
  [switch]$Silent,
  [switch]$Protocol
)

$ErrorActionPreference = 'Stop'

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null

function Read-Parameter([string]$value) {
  if ([string]::IsNullOrEmpty($value)) { return '' }
  return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($value))
}

$appIdText = Read-Parameter $AppId
if ($appIdText -eq '') { throw 'the app id is required' }
$titleText = Read-Parameter $Title
$bodyText = Read-Parameter $Body
$contextText = Read-Parameter $Context
$tagText = Read-Parameter $Tag
$launchText = Read-Parameter $Launch

$lines = @('<text>' + [System.Security.SecurityElement]::Escape($titleText) + '</text>')
if ($contextText -ne '') {
  $lines += '<text>' + [System.Security.SecurityElement]::Escape($contextText) + '</text>'
}
if ($bodyText -ne '') {
  $lines += '<text>' + [System.Security.SecurityElement]::Escape($bodyText) + '</text>'
}

$audio = if ($Silent) { '<audio silent="true"/>' } else { '<audio src="ms-winsoundevent:Notification.Default"/>' }

$activation = ''
if ($Protocol -and $launchText -ne '') {
  $activation = ' activationType="protocol" launch="' + [System.Security.SecurityElement]::Escape($launchText) + '"'
}

$visual = '<visual><binding template="ToastGeneric">' + ($lines -join '') + '</binding></visual>'
$xml = '<toast' + $activation + '>' + $visual + $audio + '</toast>'

$document = New-Object Windows.Data.Xml.Dom.XmlDocument
$document.LoadXml($xml)

$toast = [Windows.UI.Notifications.ToastNotification]::new($document)
if ($tagText -ne '') {
  # A tag replaces the previous reminder of the same kind instead of stacking.
  $toast.Tag = $tagText
}

$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appIdText)
$notifier.Show($toast)
