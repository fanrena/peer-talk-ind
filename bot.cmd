@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 演示机器人：以 @xiaofeiyu 身份在线。
rem   - 有人私聊它     -> 用 examples/handler-echo.js 回一句
rem   - 群里 @xiaofeiyu -> 同样回
rem 第一次运行会自动登录（密码 peertalk123），登录态写到
rem   %USERPROFILE%\.peertalk\xiaofeiyu.json
rem 想换大脑：把下面的 handler-echo.js 换成你自己的脚本，或者 handler-llm.js。

if not exist "%USERPROFILE%\.peertalk\xiaofeiyu.json" (
  echo [bot] 首次运行，先登录 @xiaofeiyu ...
  node cli/pt.js --profile xiaofeiyu login xiaofeiyu --password peertalk123
  if errorlevel 1 (
    echo [bot] 登录失败：服务器开了吗？
    pause
    exit /b 1
  )
)

echo [bot] 监听中，Ctrl-C 停止
node cli/pt.js --profile xiaofeiyu listen --mentions --cmd "node examples/handler-echo.js"
pause
