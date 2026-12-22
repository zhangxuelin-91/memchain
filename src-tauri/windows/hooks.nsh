; 忆链安装前自清理：结束安装目录下运行中的旧忆链与内置 node 子进程，
; 避免覆盖 node.exe 时报「无法打开要写入的文件」、装完旧进程残留占 17890。
; 只杀可执行文件路径位于 $INSTDIR\ 下的进程（带尾随反斜杠，避免误杀
; 同前缀的兄弟目录，如「忆链 MemChain2」），不误杀用户其它 node 程序。
; 杀后轮询等待进程真正退出（最多约 3 秒）再继续覆盖文件。
; 已知限制：$INSTDIR 含单引号（用户名带撇号）时 PowerShell 命令会失败，
; 此时退化为不清理、可能报文件占用，需 Windows 真机验证后另行处理。
!macro MEMCHAIN_KILL_INSTALLED
  DetailPrint "正在关闭运行中的旧忆链…"
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$p={Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith(\'$INSTDIR\' + [char]92, [System.StringComparison]::OrdinalIgnoreCase) }}; & $$p | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; for($$i=0; $$i -lt 15 -and (& $$p); $$i++){ Start-Sleep -Milliseconds 200 }"'
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MEMCHAIN_KILL_INSTALLED
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MEMCHAIN_KILL_INSTALLED
!macroend
