; ============================================================
; 自定义 NSIS 卸载逻辑（electron-builder 通过 nsis.include 自动加载）
;
; 目的：修复卸载卡死导致安装目录残留文件的问题。
;
; 根因：electron-builder 默认「普通卸载」直接执行 RMDir /r $INSTDIR，
;       而卸载器自身 Uninstall xxx.exe 正在 $INSTDIR 中运行。
;       Windows 不允许删除正在运行的 exe，RMDir 会卡死在该文件上；
;       用户强退卸载器后，安装文件就残留在目录里。
;
; 处理：
;   1. 先用 Rename 把卸载器自身移出 $INSTDIR（Rename 可以移动运行中的 exe），
;      移到 $PLUGINSDIR 后 NSIS 退出时会自动清理，等价于立即删除。
;   2. 覆盖安装（isUpdated）沿用 electron-builder 的原子移动逻辑；
;      自身已提前移走，顺便绕开 un.atomicRMDir 在根目录比较路径的缺陷。
;   3. 最后用 RMDir /r /REBOOTOK 删除剩余内容，
;      极端情况下标记重启删除，不再卡死。
; ============================================================

!macro customRemoveFiles
  ; 1. 先把正在运行的卸载器自身移出安装目录，避免「删自己」死锁
  CreateDirectory "$PLUGINSDIR\old-install"
  ClearErrors
  Rename "$INSTDIR\${UNINSTALL_FILENAME}" "$PLUGINSDIR\old-install\${UNINSTALL_FILENAME}"

  ; 2. 覆盖安装：沿用 electron-builder 的原子移动，处理其它被占用文件
  ${if} ${isUpdated}
    Push ""
    Call un.atomicRMDir
    Pop $R0
    ${if} $R0 != 0
      DetailPrint "File is busy, aborting: $R0"
      Push ""
      Call un.restoreFiles
      Pop $R0
      Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
    ${endif}
  ${endif}

  ; 3. 删除剩余文件和目录；/REBOOTOK 兜底，任何占用都只标记、不卡死
  RMDir /r /REBOOTOK "$INSTDIR"
!macroend

; ============================================================
; 卸载时询问是否清除本机配置数据
;
; 两条路径分开处理：
;   - 覆盖安装（isUpdated）：静默保留，一律不问 —— 用户只是想升级，不该被打扰
;   - 真正卸载：弹窗询问，默认按钮跟随应用内开关
;
; 默认按钮的来源：设置里打开「卸载时清除配置数据」后，应用会写
; %APPDATA%\xiaoma-guohe\uninstall-clear-data.flag。文件存在 = 默认选中「是」。
; 文件不存在（默认状态）= 默认选中「否」，手滑连按回车也不会删数据。
;
; 删除范围是两个目录：
;   %APPDATA%\xiaoma-guohe        Electron userData（IndexedDB、Local State 里的解密密钥）
;   %APPDATA%\.xiaoma-guohe       本机配置（MySQL、WebDAV、局域网剪贴板）
; 只删其一会出现「密文在、钥匙没了」的解不开状态，所以必须成对删。
; ============================================================

!macro customUnInstall
  ${ifNot} ${isUpdated}
    IfFileExists "$APPDATA\xiaoma-guohe\uninstall-clear-data.flag" uninstClearDefault uninstKeepDefault

    uninstClearDefault:
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON1|MB_TOPMOST \
        "是否同时清除本机保存的配置数据？$\r$\n$\r$\n包括：数据库同步密码、云备份与 WebDAV 账号、界面与快捷键设置。$\r$\n清除后重装需要重新填写这些信息。$\r$\n$\r$\n选「否」则保留，重装后配置原样恢复。" \
        IDYES uninstDoClear
      Goto uninstAfterClear

    uninstKeepDefault:
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2|MB_TOPMOST \
        "是否同时清除本机保存的配置数据？$\r$\n$\r$\n包括：数据库同步密码、云备份与 WebDAV 账号、界面与快捷键设置。$\r$\n清除后重装需要重新填写这些信息。$\r$\n$\r$\n选「否」则保留，重装后配置原样恢复。" \
        IDYES uninstDoClear
      Goto uninstAfterClear

    uninstDoClear:
      RMDir /r "$APPDATA\xiaoma-guohe"
      RMDir /r "$APPDATA\.xiaoma-guohe"

    uninstAfterClear:
  ${endif}
!macroend
