' Agent Automator — старт у фоні (без вікна консолі).
' Кладеться копія цього файлу в shell:startup → запускається при вході у Windows.
' Шлях до start-automator.cmd обчислюється відносно розташування цього файлу (autostart\..).
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.Run """" & fso.BuildPath(appDir, "start-automator.cmd") & """", 0, False