Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
controlPath = fso.BuildPath(scriptDir, "control.mjs")
Set sh = CreateObject("WScript.Shell")
sh.Run "node.exe """ & controlPath & """ start --boot", 0, False
