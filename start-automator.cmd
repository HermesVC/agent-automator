@echo off
setlocal
rem Agent Automator — запуск без вікна (консоль у data\autostart.log).
cd /d "%~dp0"
if not exist data mkdir data

rem уже живий? не дублюємо інстанс на тій самій порті
curl -s -o nul --max-time 3 http://127.0.0.1:8899/api/healthz && goto :alive

echo [%date% %time%] autostart server.js >> "data\autostart.log"
node server.js >> "data\autostart.log" 2>&1
goto :eof

:alive
echo [%date% %time%] уже слухає 8899 — пропущено >> "data\autostart.log"
