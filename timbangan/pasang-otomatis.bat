@echo off
setlocal EnableExtensions
rem Mendaftarkan server timbangan agar menyala otomatis saat PC hidup, lalu memeriksa hasilnya.
rem Klik kanan file ini lalu pilih "Run as administrator".

net session >nul 2>&1
if errorlevel 1 (
  echo Jalankan file ini sebagai Administrator: klik kanan, lalu pilih "Run as administrator".
  pause
  exit /b 1
)

set "DIR=%~dp0"
cd /d "%DIR%"

if /i not "%DIR%"=="C:\timbangan\" (
  echo Folder file ini: %DIR%
  echo File ini harus dijalankan dari folder C:\timbangan, karena tugas otomatis mengarah ke sana.
  echo Pindahkan semua file ke C:\timbangan lalu jalankan lagi.
  pause
  exit /b 1
)

for %%F in (server-modbus.js index.html pengaturan.json jalankan.bat tugas-timbangan.xml) do (
  if not exist "%%F" (
    echo File %%F tidak ditemukan di %DIR%
    echo Periksa namanya. File hasil unduhan kadang berganti nama, misalnya jalankan_1.bat.
    pause
    exit /b 1
  )
)

set "PORT=3000"
for /f "tokens=2 delims=:, " %%P in ('findstr /i "WEB_PORT" pengaturan.json') do set "PORT=%%P"

echo Menghentikan server lama bila ada. Semua program node.exe di PC ini ikut berhenti.
schtasks /End /TN "Timbangan Minyak" >nul 2>&1
schtasks /Delete /TN "Timbangan Minyak" /F >nul 2>&1
taskkill /IM node.exe /F >nul 2>&1

echo Mendaftarkan tugas otomatis...
schtasks /Create /TN "Timbangan Minyak" /XML "%DIR%tugas-timbangan.xml" /RU SYSTEM /F
if errorlevel 1 (
  echo.
  echo GAGAL mendaftarkan tugas otomatis. Kirim tulisan error di atas untuk diperiksa.
  pause
  exit /b 1
)

netsh advfirewall firewall delete rule name="Timbangan Web" >nul 2>&1
netsh advfirewall firewall add rule name="Timbangan Web" dir=in action=allow protocol=TCP localport=%PORT% >nul

echo Menjalankan tugas...
schtasks /Run /TN "Timbangan Minyak"
echo Menunggu server menyala, sekitar 10 detik...
ping -n 11 127.0.0.1 >nul

echo.
echo ===== HASIL PEMERIKSAAN =====
netstat -ano | findstr /R /C:":%PORT% .*LISTENING" >nul
if errorlevel 1 (
  echo [GAGAL] Belum ada server yang mendengarkan di port %PORT%.
  echo.
  echo Status tugas:
  schtasks /Query /TN "Timbangan Minyak" /V /FO LIST | findstr /i "Status Result Hasil Terakhir Last"
  echo.
  echo Isi log-server.txt:
  if exist log-server.txt (
    type log-server.txt
  ) else (
    echo [log belum dibuat, berarti jalankan.bat belum sempat berjalan]
  )
) else (
  echo [OK] Server aktif dan mendengarkan di port %PORT%.
  echo Buka http://localhost:%PORT% di browser.
)
echo.
echo Kirim tampilan layar ini jika masih bermasalah.
pause
