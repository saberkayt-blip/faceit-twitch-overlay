@echo off
chcp 65001 >nul
title FACEIT Twitch Overlay Server
echo Starting FACEIT Twitch Overlay...
node "%~dp0server.js"
pause
