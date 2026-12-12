@echo off
setlocal
rem Зупинити Agent Automator (знайти процес за портом 8899 і зняти).
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8899" ^| findstr LISTENING') do (
  echo stop pid %%a
  taskkill /PID %%a /F
)
