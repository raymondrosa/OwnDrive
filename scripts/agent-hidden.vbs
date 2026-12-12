' ============================================================================
' scripts/agent-hidden.vbs
' Lanza agent.ps1 sin mostrar ninguna ventana; lo usa la tarea programada
' NubePrivada-SyncAgent. Task Scheduler + powershell -WindowStyle Hidden puede
' dejar ver la consola al iniciar sesion; wscript con ventana 0 no muestra nada.
'
' Uso: wscript.exe agent-hidden.vbs "<ruta agent.ps1>" "<dataDir>"
' ============================================================================
Option Explicit

Dim shell, agentScript, dataDir, command
If WScript.Arguments.Count < 2 Then
    WScript.Quit 1
End If

Set shell = CreateObject("WScript.Shell")
agentScript = WScript.Arguments(0)
dataDir = WScript.Arguments(1)
command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & agentScript & """ -DataDir """ & dataDir & """"
shell.Run command, 0, False
WScript.Quit 0
