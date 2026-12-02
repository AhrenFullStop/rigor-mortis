' Task Scheduler launches the keep-alive check on the interactive desktop, and a
' console program started there flashes a window every time - every two minutes,
' all day. wscript.exe has no console of its own, so running the check through
' this with a window style of 0 means nothing ever appears on screen.
Dim sh, here
Set sh = CreateObject("WScript.Shell")
here = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
sh.Run "pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & here & "autostart.ps1""", 0, False
