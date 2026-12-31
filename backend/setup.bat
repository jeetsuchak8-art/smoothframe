@echo off
setlocal
cd /d "%~dp0"

echo SmoothFrame Companion Setup (Windows)
echo -------------------------------------

where ffmpeg >nul 2>nul
if %errorlevel%==0 (
  echo [OK] ffmpeg found on PATH.
) else (
  echo [MISSING] ffmpeg not found.
  echo   Install with: winget install Gyan.FFmpeg
  echo   Or drop ffmpeg.exe and ffprobe.exe into: %CD%\bin\
)

if exist "bin\rife-ncnn-vulkan.exe" (
  echo [OK] rife-ncnn-vulkan.exe found in bin\.
) else (
  where rife-ncnn-vulkan >nul 2>nul
  if %errorlevel%==0 (
    echo [OK] rife-ncnn-vulkan found on PATH.
  ) else (
    echo [OPTIONAL] rife-ncnn-vulkan not found (FFmpeg fallback ready).
    echo   Download from https://github.com/nihui/rife-ncnn-vulkan/releases
    echo   and extract into: %CD%\bin\
  )
)

echo.
echo Start the companion backend with:
echo   python backend\server.py
pause
