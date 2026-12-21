@echo off
chcp 65001 >nul
title 忆链 MemChain
cd /d %~dp0
where node >nul 2>nul
if errorlevel 1 (
  echo 没有检测到 Node.js，忆链需要它来运行本地服务。
  echo 请到官网下载安装 LTS 版：https://nodejs.org/zh-cn/download
  echo 装完后重新双击本文件即可。
  start https://nodejs.org/zh-cn/download
  pause
  exit /b 1
)
for /f "tokens=*" %%v in ('node -v') do set NODEVER=%%v
echo Node 版本 %NODEVER%
set MEMCHAIN_PORT=17890
set MEMCHAIN_DATA_DIR=%~dp0data
set MEMCHAIN_WORKSPACE=%~dp0workspace
echo 正在启动忆链，浏览器会自动打开 http://127.0.0.1:17890
echo 关闭本窗口即停止忆链；数据保存在 data 文件夹，不要删。
start "" /min cmd /c "timeout /t 2 >nul & start http://127.0.0.1:17890"
node app\sidecar\server.mjs
pause
