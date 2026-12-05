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
