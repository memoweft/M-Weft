[CmdletBinding(SupportsShouldProcess)]
param()
$ErrorActionPreference = 'Stop'
if ($PSCmdlet.ShouldProcess('M-Weft Nightly Regression', 'Unregister task')) {
    Unregister-ScheduledTask -TaskName 'M-Weft Nightly Regression' -Confirm:$false -ErrorAction SilentlyContinue
}
