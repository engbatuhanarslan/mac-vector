# Included in the electron-builder NSIS script (package.json, build.nsis.include).
#
# electron-builder deletes the program folder without looking at the result. When another program
# holds a file, the file stays, the entry in "Installed apps" disappears and the uninstaller still
# reports success. Version 26.18 does the same. Windows Explorer alone can cause it: it reads the icon
# from MacVector.exe for about 0.1 s after the installation, and nobody can delete the file meanwhile.

!macro customRemoveFiles
  # A folder cannot be removed while it is the working directory of this process.
  SetOutPath $TEMP

  ${if} ${isUpdated}
    # Unchanged from electron-builder: an update moves the old version aside or keeps it complete.
    CreateDirectory "$PLUGINSDIR\old-install"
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
    RMDir /r $INSTDIR
  ${else}
    # Started in place with _?= this uninstaller cannot delete its own file.
    StrCpy $R1 0
    ${if} $EXEDIR == $INSTDIR
      StrCpy $R1 1
    ${endif}

    removeFiles:
    StrCpy $R0 0
    ${do}
      RMDir /r $INSTDIR
      ${GetSize} "$INSTDIR" "/S=0B" $R2 $R3 $R4
      ${if} $R3 <= $R1
        ${exitdo}
      ${endif}
      # Explorer or a virus scanner lets go within moments, so wait up to 10 seconds.
      IntOp $R0 $R0 + 1
      Sleep 500
    ${loopuntil} $R0 >= 20

    ${if} $R3 > $R1
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME} could not be removed completely, because another program is using its files in:$\r$\n$INSTDIR$\r$\n$\r$\nClose that program, then click Retry." /SD IDCANCEL IDRETRY removeFiles
      # Keep the entry in "Installed apps" and the program it starts, so the user can try again.
      ${ifNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
        CopyFiles /SILENT "$EXEPATH" "$INSTDIR\${UNINSTALL_FILENAME}"
      ${endif}
      SetErrorLevel 2
      Abort "${PRODUCT_NAME} was not removed completely."
    ${endif}
  ${endif}
!macroend
