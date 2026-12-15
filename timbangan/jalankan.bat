@echo off
rem Menjalankan server timbangan di latar belakang dan menyalakannya lagi otomatis bila berhenti.
cd /d "%~dp0"
set NODE=C:\Program Files\nodejs\node.exe
if not exist "%NODE%" set NODE=node

:ulang
echo [%date% %time%] Server dijalankan>> log-server.txt
"%NODE%" server-modbus.js >> log-server.txt 2>&1
echo [%date% %time%] Server berhenti, mencoba lagi dalam 5 detik>> log-server.txt
ping -n 6 127.0.0.1 > nul
goto ulang
