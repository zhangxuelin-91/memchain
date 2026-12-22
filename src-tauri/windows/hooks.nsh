; 忆链安装前自清理：结束安装目录下运行中的旧忆链与内置 node 子进程，
; 避免覆盖 node.exe 时报「无法打开要写入的文件」、装完旧进程残留占 17890。
; 只杀可执行文件路径位于 $INSTDIR 下的进程，不误杀用户其它 node 程序。
!macro MEMCHAIN_KILL_INSTALLED
  DetailPrint "正在关闭运行中的旧忆链…"
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith(\'$INSTDIR\', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"'
  Sleep 800
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MEMCHAIN_KILL_INSTALLED
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MEMCHAIN_KILL_INSTALLED
!macroend
