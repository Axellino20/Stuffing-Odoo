@echo off
setlocal EnableExtensions
rem Memeriksa kenapa server timbangan tidak berjalan.
rem Klik kanan file ini lalu pilih "Run as administrator" supaya hasilnya lengkap.
cd /d "%~dp0"

set "PORT=3000"
for /f "tokens=2 delims=:, " %%P in ('findstr /i "WEB_PORT" pengaturan.json 2^>nul') do set "PORT=%%P"

echo ===== 1. Folder dan file =====
echo Folder: %CD%
for %%F in (server-modbus.js index.html pengaturan.json jalankan.bat tugas-timbangan.xml catatan-berat.json log-server.txt) do (
  if exist "%%F" (
    echo ada          %%F
  ) else (
    echo TIDAK ADA    %%F
  )
)
echo.
echo ===== 2. Node.js =====
if exist "C:\Program Files\nodejs\node.exe" (
  "C:\Program Files\nodejs\node.exe" -v
) else (
  echo node.exe tidak ada di C:\Program Files\nodejs
)
where node 2>nul || echo perintah node tidak dikenal di PATH
echo.
echo ===== 3. Tugas otomatis =====
schtasks /Query /TN "Timbangan Minyak" /V /FO LIST 2>&1 | findstr /i "TaskName Nama Status Result Hasil Terakhir Last ERROR"
echo.
echo ===== 4. Program node yang sedang berjalan =====
tasklist | findstr /i "node.exe" || echo tidak ada node.exe yang berjalan
echo.
echo ===== 5. Port %PORT% =====
netstat -ano | findstr /R /C:":%PORT% .*LISTENING" || echo tidak ada yang mendengarkan di port %PORT%
echo.
echo ===== 6. Isi log-server.txt =====
if exist log-server.txt (
  type log-server.txt
) else (
  echo log belum dibuat
)
echo.
echo Kirim tampilan layar ini untuk diperiksa.
pause
