' Run XiaomaGuohe Ai-ToolBox dev server silently (no console window).
' Called by start-dev.bat.
' Resolves node.exe explicitly: the system PATH often does NOT contain Node
' when this script is launched by double-clicking from Explorer.
'
' CHANGE: runs preflight compile check before starting. If the project has
' compile errors, a MessageBox shows the exact error instead of silent fail.
Option Explicit

Dim shell, fso, projDir, logFile, yarnCli, nodeExe, baseCmd, cmd
Dim errFile, preflightJs, rc, errText

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

projDir = "D:\小马过河Ai-ToolBox"
logFile = projDir & "\launch.log"
yarnCli = projDir & "\.yarn\releases\yarn-4.9.2.cjs"
preflightJs = projDir & "\scripts\private\preflight.js"
errFile = projDir & "\.preflight-error.txt"

If Not fso.FileExists(projDir & "\package.json") Then
    MsgBox "Cannot find " & projDir & "\package.json", vbCritical, "XiaomaGuohe Ai-ToolBox"
    WScript.Quit 1
End If

If Not fso.FileExists(yarnCli) Then
    MsgBox "Cannot find Yarn CLI: " & yarnCli, vbCritical, "XiaomaGuohe Ai-ToolBox"
    WScript.Quit 1
End If

nodeExe = FindNodeExecutable()
If nodeExe = "" Then
    MsgBox "node.exe was not found. Install Node.js or keep WorkBuddy's bundled Node available.", vbCritical, "XiaomaGuohe Ai-ToolBox"
    WScript.Quit 1
End If

shell.CurrentDirectory = projDir

' Clear host-injected variables: NODE_OPTIONS breaks node, ELECTRON_RUN_AS_NODE
' would make Electron run as plain Node and crash the main process.
baseCmd = "cmd /c set ""NODE_OPTIONS=""&& set ""ELECTRON_RUN_AS_NODE=""&& """ & nodeExe & """"

' ============ PREFLIGHT: compile check BEFORE launching ============
If fso.FileExists(preflightJs) Then
    If fso.FileExists(errFile) Then fso.DeleteFile errFile, True
    cmd = baseCmd & " """ & preflightJs & """ --error-file """ & errFile & """"
    rc = shell.Run(cmd, 0, True)
    If rc <> 0 Then
        errText = "XiaomaGuohe Ai-ToolBox cannot start: compile check failed." & vbCrLf & "Fix the errors below, then double-click start-dev.bat again." & vbCrLf & vbCrLf
        If fso.FileExists(errFile) Then
            errText = errText & ReadUtf8(errFile)
        Else
            errText = errText & "(preflight exited with code " & rc & " but no detail file was written.)"
        End If
        MsgBox errText, vbCritical + vbOKOnly, "XiaomaGuohe Ai-ToolBox - Startup Check Failed"
        WScript.Quit 1
    End If
End If
' ============ END PREFLIGHT ============

' Install dependencies first if needed (wait before starting).
' NOTE: baseCmd ends at node.exe only. Every yarn subcommand (install / run dev)
' MUST explicitly append the yarn CLI path; otherwise node.exe treats
' "install"/"run" as a module name and fails with MODULE_NOT_FOUND.
' preflight.js is different: it is plain JS, so it is passed directly to node.exe.
If Not fso.FolderExists(projDir & "\node_modules") Then
    cmd = baseCmd & " """ & yarnCli & """ install > """ & logFile & """ 2>&1"
    If shell.Run(cmd, 0, True) <> 0 Then
        MsgBox "Dependency install failed. See " & logFile, vbCritical, "XiaomaGuohe Ai-ToolBox"
        WScript.Quit 1
    End If
End If

cmd = baseCmd & " """ & yarnCli & """ run dev > """ & logFile & """ 2>&1"
shell.Run cmd, 0, False

WScript.Quit 0

' Read a UTF-8 text file (error detail from preflight) as a string.
Function ReadUtf8(path)
    Dim stm, txt
    On Error Resume Next
    Set stm = CreateObject("ADODB.Stream")
    stm.Type = 2
    stm.Charset = "utf-8"
    stm.Open
    stm.LoadFromFile path
    txt = stm.ReadText
    stm.Close
    Set stm = Nothing
    If Err.Number <> 0 Then
        ReadUtf8 = "(failed to read detail file: " & Err.Description & ")"
        Err.Clear
    Else
        ReadUtf8 = txt
    End If
    On Error GoTo 0
End Function

Function FindNodeExecutable()
    Dim localAppData, userProfile, candidates(3), i, versionsDir, folder, subfolder, env

    On Error Resume Next
    Set env = shell.Environment("PROCESS")
    localAppData = env("LOCALAPPDATA")
    userProfile = env("USERPROFILE")
    On Error GoTo 0

    If userProfile = "" Then userProfile = "C:\Users\Administrator"
    If localAppData = "" Then localAppData = userProfile & "\AppData\Local"

    candidates(0) = localAppData & "\Programs\Nodejs\node.exe"
    candidates(1) = "C:\Program Files\nodejs\node.exe"
    candidates(2) = "C:\Program Files (x86)\nodejs\node.exe"
    candidates(3) = userProfile & "\.workbuddy\binaries\node\current\node.exe"

    For i = 0 To UBound(candidates)
        If fso.FileExists(candidates(i)) Then
            FindNodeExecutable = candidates(i)
            Exit Function
        End If
    Next

    versionsDir = userProfile & "\.workbuddy\binaries\node\versions"
    If fso.FolderExists(versionsDir) Then
        Set folder = fso.GetFolder(versionsDir)
        For Each subfolder In folder.SubFolders
            If fso.FileExists(subfolder.Path & "\node.exe") Then
                FindNodeExecutable = subfolder.Path & "\node.exe"
                Exit Function
            End If
        Next
    End If

    FindNodeExecutable = ""
End Function
