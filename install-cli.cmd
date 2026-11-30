@echo off
setlocal
set "TARGET=%~dp0"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p=[Environment]::GetEnvironmentVariable('Path','User'); if($null -eq $p){$p=''}; $t='%TARGET%'.TrimEnd('\'); if(-not (($p -split ';') -contains $t)){ $new=(($p.TrimEnd(';') + ';' + $t).TrimStart(';')); [Environment]::SetEnvironmentVariable('Path',$new,'User'); Write-Host ('[PeerTalk] added to user PATH: ' + $t) } else { Write-Host ('[PeerTalk] already in user PATH: ' + $t) }"

echo.
echo Open a NEW terminal window, then run:  pt ping
pause
