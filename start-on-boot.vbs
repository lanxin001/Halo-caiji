' Halo Publisher - auto start on Windows login
' Runs the local server hidden, no console window.
' Keep this file ASCII-only so Windows Script Host reads it correctly.

Option Explicit

Dim fso, sh
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

Dim home, projectDir, serverFile, nodeExe, versionsDir, folder, subFolder, candidate

home = sh.ExpandEnvironmentStrings("%USERPROFILE%")
projectDir = home & "\WorkBuddy\2026-11-26-01-02-15\halo-publisher"
serverFile = projectDir & "\src\server.js"

If Not fso.FileExists(serverFile) Then
    WScript.Quit 1
End If

' Preferred Node path (WorkBuddy bundled runtime)
nodeExe = home & "\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"

' Fall back to the latest available bundled Node version
If Not fso.FileExists(nodeExe) Then
    versionsDir = home & "\.workbuddy\binaries\node\versions"
    If fso.FolderExists(versionsDir) Then
        Set folder = fso.GetFolder(versionsDir)
        For Each subFolder In folder.SubFolders
            candidate = subFolder.Path & "\node.exe"
            If fso.FileExists(candidate) Then
                nodeExe = candidate
            End If
        Next
    End If
End If

' Fall back to system Node on PATH
If Not fso.FileExists(nodeExe) Then
    nodeExe = "node.exe"
End If

sh.CurrentDirectory = projectDir
sh.Run """" & nodeExe & """ """ & serverFile & """", 0, False

Set folder = Nothing
Set fso = Nothing
Set sh = Nothing
