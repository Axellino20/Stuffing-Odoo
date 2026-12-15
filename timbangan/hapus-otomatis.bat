@echo off
rem Menghentikan dan menghapus tugas otomatis server timbangan.
rem Klik kanan file ini lalu pilih "Run as administrator".

net session >nul 2>&1
if errorlevel 1 (
  echo Jalankan file ini sebagai Administrator: klik kanan, lalu pilih "Run as administrator".
  pause
  exit /b 1
)

schtasks /End /TN "Timbangan Minyak" >nul 2>&1
schtasks /Delete /TN "Timbangan Minyak" /F
taskkill /IM node.exe /F >nul 2>&1
echo Tugas otomatis dihapus dan server dihentikan.
pause
